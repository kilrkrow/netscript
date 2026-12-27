/**
 * Geometry checks for a laid-out model and its routes.
 *
 * Geometry bugs show up neither in types nor in a glance at the SVG, so these
 * rules are the written definition of a correct drawing (adapted from
 * FlowScript's route-invariants helper):
 *
 *   1. every device is placed, and no two cards overlap;
 *   2. every waypoint is finite and every segment is orthogonal;
 *   3. a route starts on the border of `from` and ends on the border of `to`;
 *   4. no route crosses a card, including back through its own;
 *   5. no two routes share a port;
 *   6. no two routes run on top of each other.
 *
 * Returns readable violations so a failing test names the offending cable.
 */
import type { Device, Pt } from "../../src/model.ts";

export interface Routed { from: string; to: string; pts: Pt[]; }

const PORT_MIN_GAP = 4;
const OVERLAP_MIN = 2;
const EPS = 0.5;

interface Box { x0: number; y0: number; x1: number; y1: number; }
const boxOf = (d: Device, grow = 0): Box => ({
  x0: d.x! - d.w! / 2 - grow, x1: d.x! + d.w! / 2 + grow,
  y0: d.y! - d.h! / 2 - grow, y1: d.y! + d.h! / 2 + grow,
});
const hits = (a: Pt, b: Pt, r: Box): boolean =>
  Math.max(a.x, b.x) > r.x0 && Math.min(a.x, b.x) < r.x1 &&
  Math.max(a.y, b.y) > r.y0 && Math.min(a.y, b.y) < r.y1;
const onBorder = (p: Pt, r: Box): boolean => {
  const inX = p.x >= r.x0 - EPS && p.x <= r.x1 + EPS, inY = p.y >= r.y0 - EPS && p.y <= r.y1 + EPS;
  const onX = Math.abs(p.x - r.x0) < EPS || Math.abs(p.x - r.x1) < EPS;
  const onY = Math.abs(p.y - r.y0) < EPS || Math.abs(p.y - r.y1) < EPS;
  return inX && inY && (onX || onY);
};
const span = (a1: number, a2: number, b1: number, b2: number): number =>
  Math.min(Math.max(a1, a2), Math.max(b1, b2)) - Math.max(Math.min(a1, a2), Math.min(b1, b2));

/** Length over which two axis-aligned segments run on top of each other. */
function overlap(a: Pt, b: Pt, c: Pt, d: Pt): number {
  const flat = (p: Pt, q: Pt) => Math.abs(p.y - q.y) < EPS, up = (p: Pt, q: Pt) => Math.abs(p.x - q.x) < EPS;
  if (flat(a, b) && flat(c, d) && Math.abs(a.y - c.y) < 1) return span(a.x, b.x, c.x, d.x);
  if (up(a, b) && up(c, d) && Math.abs(a.x - c.x) < 1) return span(a.y, b.y, c.y, d.y);
  return 0;
}

export function violations(devices: Device[], routes: Routed[]): string[] {
  const v: string[] = [];
  const unplaced = devices.filter((d) => ![d.x, d.y, d.w, d.h].every(Number.isFinite));
  if (unplaced.length) return unplaced.map((d) => `${d.id}: not placed`);

  const byId = new Map(devices.map((d) => [d.id, d]));
  devices.forEach((a, i) => devices.slice(i + 1).forEach((b) => {
    const p = boxOf(a), q = boxOf(b);
    if (span(p.x0, p.x1, q.x0, q.x1) > EPS && span(p.y0, p.y1, q.y0, q.y1) > EPS) v.push(`cards overlap: ${a.id} / ${b.id}`);
  }));

  const ok: (Routed & { name: string })[] = [];
  for (const r of routes) {
    const name = `${r.from} -> ${r.to}`, { pts } = r;
    if (pts.length < 2 || pts.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) { v.push(`${name}: bad waypoints`); continue; }
    ok.push({ ...r, name });
    if (!onBorder(pts[0], boxOf(byId.get(r.from)!))) v.push(`${name}: does not start on ${r.from}`);
    if (!onBorder(pts[pts.length - 1], boxOf(byId.get(r.to)!))) v.push(`${name}: does not end on ${r.to}`);
    for (let i = 1; i < pts.length; i++)
      if (Math.abs(pts[i].x - pts[i - 1].x) > EPS && Math.abs(pts[i].y - pts[i - 1].y) > EPS) v.push(`${name}: segment ${i} is diagonal`);
    for (const d of devices) {
      const own = d.id === r.from || d.id === r.to, card = boxOf(d, own ? -1 : 0);
      if (pts.some((p, i) => i > 0 && hits(pts[i - 1], p, card))) v.push(`${name}: crosses card ${d.id}`);
    }
  }

  ok.forEach((a, i) => ok.slice(i + 1).forEach((b) => {
    const ends = (r: Routed) => [r.pts[0], r.pts[r.pts.length - 1]];
    if (ends(a).some((p) => ends(b).some((q) => Math.hypot(p.x - q.x, p.y - q.y) < PORT_MIN_GAP))) v.push(`shared port: ${a.name} / ${b.name}`);
    let worst = 0;
    for (let s = 1; s < a.pts.length; s++) for (let t = 1; t < b.pts.length; t++)
      worst = Math.max(worst, overlap(a.pts[s - 1], a.pts[s], b.pts[t - 1], b.pts[t]));
    if (worst > OVERLAP_MIN) v.push(`lines overlap ${worst.toFixed(0)}px: ${a.name} / ${b.name}`);
  }));
  return v;
}
