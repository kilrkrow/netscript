import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseNet } from "../src/parser.ts";
import { renderView, type View } from "../src/views.ts";
import { layoutModel } from "../src/layout.ts";
import { buildRoutes } from "../src/router.ts";
import { layoutTubes, dropLines } from "../src/tube.ts";

interface Box { t: string; x0: number; y0: number; x1: number; y1: number; }
const attrs = (tag: string): Record<string, string> => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));

/** Text a reader could not read: hidden by a card, on top of other text, or off the page. */
function unreadable(src: string, theme: string, view: View = "topology"): string[] {
  const svg = renderView(parseNet(src), { theme, view });
  const [, W, H] = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/)!.map(Number);
  const shift = Number(svg.match(/<g transform="translate\(([\d.]+),0\)">/)?.[1] ?? 0);
  const cards = [...svg.matchAll(/<clipPath id="[^"]*">(<rect[^>]*>)/g)].map((m): Box => {
    const a = attrs(m[1]), x = +a.x + shift, y = +a.y;
    return { t: "card", x0: x, y0: y, x1: x + +a.width, y1: y + +a.height };
  });
  const inCard = [...svg.matchAll(/<g clip-path[\s\S]*?\n<\/g>/g)].map((m) => [m.index, m.index + m[0].length]);
  const texts = [...svg.matchAll(/<text ([^>]*)>([^<]*)<\/text>/g)].map((m) => {
    const a = attrs(m[1]), size = +a["font-size"], w = m[2].length * (size * 0.56 + +(a["letter-spacing"] ?? 0)), x = +a.x + shift;
    const x0 = a["text-anchor"] === "middle" ? x - w / 2 : a["text-anchor"] === "end" ? x - w : x;
    const mid = +a.y - (a["dominant-baseline"] === "middle" ? 0 : size * 0.33);
    return { t: m[2], x0, x1: x0 + w, y0: mid - size / 2, y1: mid + size / 2, own: inCard.some(([s, e]) => m.index > s && m.index < e) };
  });
  const hits = (a: Box, b: Box) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 2 && Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) > 2;
  return texts.flatMap((a, i) => [
    ...(a.x0 < 0 || a.x1 > W || a.y0 < 0 || a.y1 > H ? [`"${a.t}" leaves the page`] : []),
    ...(!a.own && cards.some((c) => hits(a, c)) ? [`"${a.t}" is under a card`] : []),
    ...texts.slice(i + 1).filter((b) => hits(a, b)).map((b) => `"${a.t}" overlaps "${b.t}"`),
  ]);
}
const THEMES = ["clean", "blueprint", "clean-hybrid", "blueprint-hybrid", "clean-logical"];
const readable = (src: string) => { for (const theme of THEMES) assert.deepEqual(unreadable(src, theme), [], theme); };

const OFFICE = `isp cloud "Internet"
fw1 firewall "Firewall 1"
fw2 firewall "Firewall 2"
core switch "Core switch"
access switch "Access" tier tor
files storage "File server" mgmt 10.1.20.5 {
  port e0 "eth0"
  port e1 "eth1"
}
print server "Printer server"
ws desktop "Workstation"
fw1 -> isp : 1G
fw2 -> isp : 1G
fw1 -- fw2 : 10G lag
fw1 -> core : 10G
fw2 -> core : 10G
access -> core : 10G lag
access -> files.e0 : 1G
access -> files.e1 : 1G
access -> print : 1G lag
access -> ws : 1G lag
bond bond0 on files mode lacp {
  member e0
  member e1
}
vlan 20 "Servers" subnet 10.1.20.0/24 {
  member files addr 10.1.20.5
  member print addr 10.1.20.6
}
flow ws -> files : tcp/445
`;

test("a firewall pair, bonds and addresses stay readable", () => readable(OFFICE));

test("labels state the real speed, and port names are visible", () => {
  const svg = renderView(parseNet(OFFICE), { theme: "clean" });
  assert.match(svg, />10G LAG</);
  assert.match(svg, />1G LAG</);
  assert.match(svg, />eth0</);
  assert.doesNotMatch(svg, />WAN</);   // the internet links were declared as 1G
});

test("a subnet with only a firewall in it stays below every device", () => {
  const src = 'fw firewall "FW"\ncore switch "Core"\nh server "Host"\nfw -> core : 10G\ncore -> h : 1G\nvlan 5 "Edge" subnet 10.0.5.0/24 {\n  member fw addr 10.0.5.1\n}\n';
  readable(src);
});

test("a drop to a subnet never runs behind a card or along a cable", () => {
  const m = parseNet(OFFICE.replace("vlan 20", 'vlan 5 "Uplink" subnet 10.0.5.0/24 {\n  member fw1 addr 10.0.5.1\n  member core\n}\nvlan 20'));
  layoutModel(m);
  const cables = buildRoutes(m).flatMap((r) => r.slice(1).map((b, i) => ({ a: r[i], b, owner: "" })));
  const { tubes } = layoutTubes(m, () => "#000", [], cables);
  const bad: string[] = [];
  for (const d of tubes.flatMap((t) => t.drops)) for (const { a, b } of dropLines(d, "")) {
    const [x0, x1, y0, y1] = [Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y)];
    for (const c of m.devices) if (x1 > c.x! - c.w! / 2 && x0 < c.x! + c.w! / 2 && y1 > c.y! - c.h! / 2 + 0.5 && y0 < c.y! + c.h! / 2 - 0.5) bad.push(`${d.device} behind ${c.id}`);
    for (const c of cables) if (a.x === b.x && c.a.x === c.b.x && Math.abs(a.x - c.a.x) < 4 && Math.min(y1, Math.max(c.a.y, c.b.y)) - Math.max(y0, Math.min(c.a.y, c.b.y)) > 1) bad.push(`${d.device} along a cable`);
  }
  assert.ok(tubes.some((t) => t.drops.some((d) => d.device === "fw1")));
  assert.deepEqual(bad, []);
});

test("the traffic view leaves out devices with nothing to say", () => {
  const traffic = renderView(parseNet(OFFICE), { theme: "blueprint", view: "traffic" });
  assert.doesNotMatch(traffic, />Core switch</);
  assert.match(traffic, />Workstation</);
  assert.deepEqual(unreadable(OFFICE, "blueprint", "traffic"), []);
  const idle = renderView(parseNet('a server "Idle" {\n  service s "Web" tcp/80\n}\nb server "B"\nc server "C"\nflow b -> c : icmp\n'), { view: "traffic" });
  assert.match(idle, />Idle</);        // a service nobody reaches is worth seeing
  assert.match(idle, />1 SERVICE</);
});

test("random networks stay readable", () => {
  let seed = 3;
  const rnd = (n: number) => {   // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const failed: string[] = [];
  for (let run = 0; run < 60; run++) {
    const ids: string[] = [];
    let src = "";
    const add = (id: string, kind: string) => {
      ids.push(id);
      src += `${id} ${kind} "${["Web", "Proxmox node", "backup-appliance"][rnd(3)]} ${id}" mgmt 10.0.0.${rnd(250)} {\n  port e0 "eth0" addr 10.0.1.${rnd(250)}\n  port e1 "eth1"\n}\n`;
    };
    for (let i = 1 + rnd(2); i > 0; i--) add(`fw${i}`, "firewall");
    for (let i = 1 + rnd(2); i > 0; i--) add(`c${i}`, "switch");
    for (let i = 1 + rnd(5); i > 0; i--) add(`h${i}`, "server");
    // Every cable gets its own port where one is free, as on real hardware.
    const used = new Map<string, number>();
    const end = (d: string) => { const n = used.get(d) ?? 0; used.set(d, n + 1); return n < 2 ? `${d}.e${n}` : d; };
    ids.slice(1).forEach((d, i) => { src += `${end(d)} -> ${end(ids[rnd(i + 1)])} : ${["1G", "10G", "100G"][rnd(3)]}${rnd(3) ? "" : " lag"}\n`; });
    for (let v = 1; v <= rnd(3); v++) {
      src += `vlan ${v} "Net ${v}"${rnd(3) ? ` subnet 10.0.${v}.0/24` : ""} {\n${ids.filter(() => rnd(2)).map((d) => `  member ${d} addr 10.0.${v}.${rnd(250)}\n`).join("")}}\n`;
    }
    src += `bond b0 on ${ids[rnd(ids.length)]} mode lacp {\n  member e0\n  member e1\n}\n`;
    for (const theme of THEMES) {
      const found = unreadable(src, theme);
      if (found.length) failed.push(`run ${run} ${theme}: ${found.join("; ")}\n${src}`);
    }
  }
  assert.equal(failed.length, 0, `${failed.length} pictures failed, first:\n${failed[0]}`);
});
