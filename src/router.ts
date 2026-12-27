/**
 * NetScript router — orthogonal cabling between horizontal ROWS of cards
 * (wan / edge / core / tor / host), with a GAP between each pair of rows.
 *
 * Works in two steps, because row heights depend on the cabling:
 *
 *   1. `planLinks` needs only x positions. It picks each cable's ports, its
 *      vertical channel (if it skips a row) and its horizontal lane in a gap.
 *   2. `rowCenters` grows any gap whose lanes don't fit; layout.ts places the
 *      cards from that, and `buildRoutes` turns the plan into points.
 *
 * Every vertical in a gap (port or channel) gets its own x, and overlapping
 * horizontals get their own lane, so no two cables run on top of each other.
 * Line jumps mark the crossings that remain. It does NOT minimise crossings
 * (no node/lane reordering).
 */
import type { NetModel, Device, Link, Pt, Tier } from "./model.ts";
import { top, bottom, leftP, rightP } from "./model.ts";

export type Seg = { x1: number; y1: number; x2: number; y2: number; o: "h" | "v" };

/** Rows top to bottom: default centre y, and the extent of its cards around it. */
const ROW_SPEC: { tier: Tier; y: number; up: number; down: number }[] = [
  { tier: "wan", y: 44, up: 23, down: 23 },
  { tier: "edge", y: 150, up: 27, down: 27 },
  { tier: "core", y: 278, up: 26, down: 26 },
  { tier: "tor", y: 400, up: 25, down: 25 },
  { tier: "host", y: 520, up: 24, down: 64 },   // down includes the host stagger
];
const HOST_ROW = 4;
const rowOfTier = (t: Tier): number => ROW_SPEC.findIndex((s) => s.tier === t);

const LANE_TOP = 20;       // row above -> first lane
const LANE_BOTTOM = 24;    // last lane -> row below
const LANE_STEP = 12;
const PORT_PITCH = 10;     // cards widen so ports get at least this
export const PORT_INSET = 8;      // keep ports off rounded corners
export const RISER_GAP = 6;       // min x distance between two verticals in a gap
const SNAP = 14;           // straighten a jog shorter than this
const SIDE_OFFSETS = [0, -16, 16];   // parallel side-to-side links

export function allocLanes(
  runs: { key: string; x1: number; x2: number }[], y0: number, gap: number, margin = 12,
): Record<string, number> {
  const slots: [number, number][][] = [];
  const ys: Record<string, number> = {};
  for (const r of [...runs].sort((a, b) => Math.abs(b.x2 - b.x1) - Math.abs(a.x2 - a.x1))) {
    const xlo = Math.min(r.x1, r.x2), xhi = Math.max(r.x1, r.x2);
    let placed = false;
    for (let i = 0; i < slots.length; i++) {
      if (slots[i].every(([a, b]) => xhi + margin < a || xlo - margin > b)) {
        slots[i].push([xlo, xhi]); ys[r.key] = y0 + i * gap; placed = true; break;
      }
    }
    if (!placed) { ys[r.key] = y0 + slots.length * gap; slots.push([[xlo, xhi]]); }
  }
  return ys;
}

export function classify(m: NetModel): void {
  const id = new Map(m.devices.map((d) => [d.id, d]));
  for (const l of m.links) {
    const [hi, lo] = [rowOfTier(id.get(l.a)!.tier), rowOfTier(id.get(l.b)!.tier)].sort((p, q) => p - q);
    if (hi === lo) l.klass = "peer";
    else if (hi === 0) l.klass = "wan";
    else if (hi === 1 && lo === 2) l.klass = "e2c";
    else if (hi === 2 && lo === 3) l.klass = "uplink";
    else if (hi === 3) l.klass = "intra";
    else l.klass = "skip";
  }
}

/** Card width needed to give every cable on a device's busiest side a port. */
export function portWidth(m: NetModel, d: Device): number {
  const byId = new Map(m.devices.map((x) => [x.id, x]));
  let up = 0, down = 0, same = 0;
  for (const l of m.links) for (const [me, other] of [[l.a, l.b], [l.b, l.a]]) {
    if (me !== d.id) continue;
    const delta = rowOfTier(byId.get(other)!.tier) - rowOfTier(d.tier);
    if (delta < 0) up++; else if (delta > 0) down++; else same++;
  }
  return 2 * PORT_INSET + PORT_PITCH * (Math.max(up, down) + same);
}

interface LinkEnd { dev: Device; side: "top" | "bottom"; gap: number; x: number; toward: number; }
interface PlannedLink {
  /** Straight side-to-side peer link: y offset from the card centre. */
  sideOffset?: number;
  /** `hi` is the end in the upper row; `flip` when that is the link's b end. */
  hi?: LinkEnd; lo?: LinkEnd; flip?: boolean;
  /** x of the vertical run past intermediate rows, for links that skip one. */
  channel?: number;
}
export interface LinkPlan {
  links: PlannedLink[];
  /** Per gap: lane index by link index. */
  lanes: Record<string, number>[];
  laneCounts: number[];
  /** Rightmost channel, so the canvas can include it. */
  right: number;
}

/** Choose ports, channels and lanes. Needs x and w on every device, not y. */
export function planLinks(m: NetModel): LinkPlan {
  const byId = new Map(m.devices.map((d) => [d.id, d]));
  const rows = ROW_SPEC.map((s) => m.devices.filter((d) => d.tier === s.tier).sort((p, q) => p.x! - q.x!));
  const gaps = ROW_SPEC.slice(1);
  const ends: LinkEnd[] = [];
  const sideUsed = new Map<string, number>();

  const links = m.links.map((l): PlannedLink => {
    const a = byId.get(l.a)!, b = byId.get(l.b)!;
    const ra = rowOfTier(a.tier), rb = rowOfTier(b.tier);
    if (ra === rb && ra !== HOST_ROW && Math.abs(rows[ra].indexOf(a) - rows[ra].indexOf(b)) === 1) {
      const key = [l.a, l.b].sort().join("\n"), n = sideUsed.get(key) ?? 0;
      sideUsed.set(key, n + 1);
      if (n < SIDE_OFFSETS.length) return { sideOffset: SIDE_OFFSETS[n] };
    }
    const flip = rb < ra;
    const [hiD, loD] = flip ? [b, a] : [a, b];
    const r1 = Math.min(ra, rb), r2 = Math.max(ra, rb);
    // Same-row links loop through one gap: above for tor/host (tubes hang below
    // hosts), below for the rest.
    const loopUp = r1 === r2 && r1 >= 3;
    const hi: LinkEnd = { dev: hiD, side: loopUp ? "top" : "bottom", gap: loopUp ? r1 - 1 : r1, x: 0, toward: loD.x! };
    const lo: LinkEnd = r1 === r2 ? { ...hi, dev: loD, toward: hiD.x! }
      : { dev: loD, side: "top", gap: r2 - 1, x: 0, toward: hiD.x! };
    ends.push(hi, lo);
    return { hi, lo, flip };
  });

  // Ports: ordered by where the cable goes, spread evenly about the card centre.
  const sides = new Map<string, LinkEnd[]>();
  for (const e of ends) {
    const key = `${e.side}\n${e.dev.id}`;
    sides.set(key, [...(sides.get(key) ?? []), e]);
  }
  for (const es of sides.values()) {
    es.sort((p, q) => p.toward - q.toward);
    const { x, w } = es[0].dev;
    const pitch = Math.min(es[0].side === "top" ? 14 : 42, (w! - 2 * PORT_INSET) / es.length);
    es.forEach((e, i) => { e.x = x! + (i - (es.length - 1) / 2) * pitch; });
  }

  // Give every vertical in a gap its own x.
  const risers: number[][] = gaps.map(() => []);
  const free = (x: number, inGaps: number[]) => inGaps.every((g) => risers[g].every((t) => Math.abs(t - x) >= RISER_GAP));
  const settle = (e: LinkEnd): void => {
    const min = e.dev.x! - e.dev.w! / 2 + PORT_INSET, max = e.dev.x! + e.dev.w! / 2 - PORT_INSET;
    for (let d = 0; d <= e.dev.w!; d++) {
      const x = [e.x - d, e.x + d].find((c) => c >= min && c <= max && free(c, [e.gap]));
      if (x !== undefined) { e.x = x; break; }
    }
    risers[e.gap].push(e.x);
  };
  for (const { hi } of links) if (hi) settle(hi);
  for (const { hi, lo } of links) {
    if (!hi || !lo) continue;
    const min = lo.dev.x! - lo.dev.w! / 2 + PORT_INSET, max = lo.dev.x! + lo.dev.w! / 2 - PORT_INSET;
    // Straighten a short jog — only this cable's own riser may already be there.
    const aligned = hi.gap === lo.gap && hi.side !== lo.side && Math.abs(hi.x - lo.x) <= SNAP && hi.x >= min && hi.x <= max
      && risers[lo.gap].filter((t) => Math.abs(t - hi.x) < RISER_GAP).length === 1;
    if (aligned) lo.x = hi.x; else settle(lo);
  }

  // Channels for links that skip a row: nearest x that misses every card on the way.
  let right = 0;
  for (const p of links) {
    const { hi, lo } = p;
    if (!hi || !lo || hi.gap === lo.gap) continue;
    const between = rows.slice(hi.gap + 1, lo.gap + 1).flat();
    const inGaps = gaps.map((_, g) => g).filter((g) => g >= hi.gap && g <= lo.gap);
    const clear = (x: number) => x >= PORT_INSET && between.every((d) => Math.abs(x - d.x!) >= d.w! / 2 + 10);
    // Its own two ports are in `risers`, so running straight down from one is
    // allowed only when nothing else is near it.
    const own = (x: number, e: LinkEnd) => x === e.x && inGaps.every((g) =>
      risers[g].filter((t) => Math.abs(t - x) < RISER_GAP).length === (g === e.gap ? 1 : 0));
    const candidates = [lo.x, hi.x];
    for (const d of between) for (let k = 0; k <= m.links.length * 4; k++)
      candidates.push(d.x! - d.w! / 2 - 10 - k * RISER_GAP, d.x! + d.w! / 2 + 10 + k * RISER_GAP);
    for (let k = 1; k <= m.links.length * 4; k++) candidates.push(lo.x - k * RISER_GAP, lo.x + k * RISER_GAP);
    const cost = (x: number) => Math.abs(x - hi.x) + Math.abs(x - lo.x);
    let best: number | undefined;
    for (const x of candidates)
      if ((best === undefined || cost(x) < cost(best)) && clear(x) && (free(x, inGaps) || own(x, hi) || own(x, lo))) best = x;
    p.channel = best ?? lo.x;
    for (const g of inGaps) risers[g].push(p.channel);
    right = Math.max(right, p.channel);
  }

  // Lanes: one horizontal run per link per gap.
  const runs: { key: string; x1: number; x2: number }[][] = gaps.map(() => []);
  links.forEach((p, i) => {
    if (!p.hi || !p.lo) return;
    const add = (g: number, x1: number, x2: number) => { if (x1 !== x2) runs[g].push({ key: String(i), x1, x2 }); };
    if (p.channel === undefined) add(p.hi.gap, p.hi.x, p.lo.x);
    else { add(p.hi.gap, p.hi.x, p.channel); add(p.lo.gap, p.channel, p.lo.x); }
  });
  const lanes = runs.map((r) => allocLanes(r, 0, 1));
  const laneCounts = lanes.map((l) => Object.values(l).reduce((n, i) => Math.max(n, i + 1), 0));
  return { links, lanes, laneCounts, right };
}

/** Centre y of each row, with gaps grown to hold their lanes. */
export function rowCenters(plan: LinkPlan): Record<Tier, number> {
  const out = {} as Record<Tier, number>;
  let extra = 0;
  ROW_SPEC.forEach((row, i) => {
    if (i > 0 && plan.laneCounts[i - 1] > 0) {
      const above = ROW_SPEC[i - 1];
      const room = (row.y - row.up) - (above.y + above.down);
      extra += Math.max(0, LANE_TOP + (plan.laneCounts[i - 1] - 1) * LANE_STEP + LANE_BOTTOM - room);
    }
    out[row.tier] = row.y + extra;
  });
  return out;
}

/** Points for every link, each running from the link's a end to its b end. */
export function buildRoutes(m: NetModel): Pt[][] {
  classify(m);
  const id = new Map(m.devices.map((d) => [d.id, d]));
  const plan = planLinks(m), centers = rowCenters(plan);
  const laneY = (gap: number, link: number): number =>
    centers[ROW_SPEC[gap].tier] + ROW_SPEC[gap].down + LANE_TOP + (plan.lanes[gap][String(link)] ?? 0) * LANE_STEP;

  return m.links.map((l, i) => {
    const p = plan.links[i];
    if (p.sideOffset !== undefined) {
      const a = id.get(l.a)!, b = id.get(l.b)!;
      const [s, t] = a.x! < b.x! ? [rightP(a), leftP(b)] : [leftP(a), rightP(b)];
      return [{ x: s.x, y: s.y + p.sideOffset }, { x: t.x, y: t.y + p.sideOffset }];
    }
    const hi = p.hi!, lo = p.lo!;
    const portY = (e: LinkEnd) => (e.side === "top" ? top(e.dev) : bottom(e.dev)).y;
    const pts: Pt[] = [{ x: hi.x, y: portY(hi) }];
    // Move along the lane in `gap` to x; a run that is already there adds nothing.
    const along = (gap: number, x: number) => {
      const from = pts[pts.length - 1].x;
      if (from === x) return;
      pts.push({ x: from, y: laneY(gap, i) }, { x, y: laneY(gap, i) });
    };
    if (p.channel !== undefined) along(hi.gap, p.channel);
    along(lo.gap, lo.x);
    pts.push({ x: lo.x, y: portY(lo) });
    return p.flip ? pts.reverse() : pts;
  });
}

export const segments = (pts: Pt[]): Seg[] => {
  const out: Seg[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const p = pts[i], q = pts[i + 1];
    out.push({ x1: p.x, y1: p.y, x2: q.x, y2: q.y, o: Math.abs(p.y - q.y) < 0.5 ? "h" : "v" });
  }
  return out;
};

/** The polyline shifted `d` px sideways, so that ±d gives a parallel pair round every corner. */
export function offsetPts(pts: Pt[], d: number): Pt[] {
  // Sideways means perpendicular to the direction of travel. A constant x/y shift
  // would make the two lines swap sides, and cross, at every other corner.
  const segs = segments(pts).map((s) => s.o === "v"
    ? { o: s.o, x: s.x1 - Math.sign(s.y2 - s.y1) * d, y: s.y1 }
    : { o: s.o, x: s.x1, y: s.y1 + Math.sign(s.x2 - s.x1) * d });
  return pts.map((p, i) => {
    const v = [segs[i - 1], segs[i]].find((s) => s?.o === "v"), h = [segs[i - 1], segs[i]].find((s) => s?.o === "h");
    return { x: v ? v.x : p.x, y: h ? h.y : p.y };
  });
}

function jumpsOnH(h: Seg, foreignV: Seg[], r: number): number[] {
  const y = h.y1, lo = Math.min(h.x1, h.x2), hi = Math.max(h.x1, h.x2), xs: number[] = [];
  for (const v of foreignV) {
    const vx = v.x1, vlo = Math.min(v.y1, v.y2), vhi = Math.max(v.y1, v.y2);
    if (lo + 4 < vx && vx < hi - 4 && vlo + 1 < y && y < vhi - 1) xs.push(vx);
  }
  return [...new Set(xs)].sort((a, b) => a - b);
}

export function pathD(pts: Pt[], myIdx: number, allSegs: Seg[][], jumps = true, r = 5): string {
  const segs = segments(pts);
  let foreignV: Seg[] = [];
  if (jumps) allSegs.forEach((ss, j) => { if (j !== myIdx) foreignV = foreignV.concat(ss.filter((s) => s.o === "v")); });
  let d = `M ${segs[0].x1.toFixed(1)},${segs[0].y1.toFixed(1)} `;
  for (const s of segs) {
    if (s.o === "v" || !jumps) { d += `L ${s.x2.toFixed(1)},${s.y2.toFixed(1)} `; continue; }
    const y = s.y1, l2r = s.x2 >= s.x1;
    let jx = jumpsOnH(s, foreignV, r); if (!l2r) jx = jx.reverse();
    for (const x of jx) {
      const sweep = l2r ? 1 : 0;
      d += `L ${(x - r).toFixed(1)},${y.toFixed(1)} A ${r},${r} 0 0 ${sweep} ${(x + r).toFixed(1)},${y.toFixed(1)} `;
    }
    d += `L ${s.x2.toFixed(1)},${s.y2.toFixed(1)} `;
  }
  return d.trim();
}
