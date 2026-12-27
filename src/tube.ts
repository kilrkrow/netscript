/**
 * NetScript Ethernet tubes — Visio-style L2 buses.
 *
 * Multi-segment geometry (with layoutBusBands):
 *
 *     [Default hosts]     spur root on host bottom, drop down
 *            |
 *     ══ Default 192.168.86.0/24 ══
 *
 *     ══ iot 192.168.86.0/24 ══
 *            |
 *     [iot hosts]         spur root on host top, drop down from tube
 *
 * Callout = last octet only (class C is on the tube). Flag bar "|".
 */
import type { NetModel, Device, Pt } from "./model.ts";
import { escapeXml as esc } from "./model.ts";
import type { Theme } from "./themes.ts";
import { resolveSegments, portOf } from "./logical.ts";
import { usesBusBands } from "./layout.ts";
import { LabelSpace, type LabelBox, type LabelLine } from "./labels.ts";

const TUBE_H = 20;
const BAND_GAP = 52;
const SIDE_PAD = 56;
const ARM_DX = 64;
const ARM_DY = 28;
const FLAG_HALF = 11;
const DROP_GAP = 8;
const STEP_OUT = 9;    // above the first cable lane, which starts 20 below a card

export interface TubeDrop {
  device: string;
  port?: string;
  portLabel?: string;
  addr?: string;
  path: Pt[];
  spurRoot: Pt;
  /** Hosts above tube (drop down) vs hosts below (drop down from tube). */
  hostsAbove: boolean;
  /** Callout: the flag bar's centre, and which way its text runs. */
  flag?: { x: number; y: number; right: boolean };
}

export interface TubeLayout {
  id: string;
  name: string;
  subnet?: string;
  color: string;
  y: number;
  x1: number;
  x2: number;
  drops: TubeDrop[];
}

export interface TubesResult {
  tubes: TubeLayout[];
  bottom: number;
  padL: number;
  padR: number;
  /** Space the tubes and callouts occupy, for later labels to avoid. */
  boxes: LabelBox[];
}

/** Class C on tube → callout last octet only. */
export function hostOctet(addr?: string): string | undefined {
  if (!addr) return undefined;
  const s = addr.trim();
  if (!s) return undefined;
  if (s.startsWith(".")) return s;
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) return `.${m[4]}`;
  if (/^\d{1,3}$/.test(s)) return `.${s}`;
  return s;
}

function shouldDrop(m: NetModel, deviceId: string, segmentHasHost: boolean): boolean {
  const d = m.devices.find((x) => x.id === deviceId);
  if (!d) return false;
  if (d.tier === "host") return true;
  if (d.tier === "edge" || d.kind === "firewall" || d.kind === "router") return true;
  if (!segmentHasHost) return true;
  return false;
}

/**
 * `avoid` is text already on the page (rack names) that callouts must keep off;
 * `cables` are lines a drop must not run along.
 */
export function layoutTubes(m: NetModel, colorAt: (i: number) => string, avoid: LabelBox[] = [], cables: LabelLine[] = []): TubesResult {
  const segs = resolveSegments(m);
  const byId = new Map(m.devices.map((d) => [d.id, d]));
  const tubes: TubeLayout[] = [];
  let padL = 48, padR = 100;
  let globalMinX = Infinity, globalMaxX = -Infinity;

  for (const d of m.devices) {
    if (d.x == null || d.w == null) continue;
    globalMinX = Math.min(globalMinX, d.x - d.w / 2);
    globalMaxX = Math.max(globalMaxX, d.x + d.w / 2);
  }
  if (!Number.isFinite(globalMinX)) { globalMinX = 0; globalMaxX = 400; }

  // Track the bottom of the previous tube so later tubes stack cleanly
  // when host bands leave a shared gap.
  let prevTubeBottom = -Infinity;
  // With rows of other devices about, a tube goes below all of them: it spans the
  // whole drawing, so anywhere higher it would run through a row.
  const banded = usesBusBands(m);
  const lowest = Math.max(...m.devices.map((d) => (d.y ?? 0) + (d.h ?? 0) / 2));
  const dropXs: number[] = [];

  /** Could a drop run down `x` over `ys` without touching another card, drop or cable? */
  const clear = (x: number, [y0, y1]: number[], dev: Device): boolean =>
    dropXs.every((v) => Math.abs(v - x) >= DROP_GAP)
    && m.devices.every((d) => d === dev || Math.abs(x - d.x!) >= d.w! / 2 + 8 || d.y! + d.h! / 2 <= y0 || d.y! - d.h! / 2 >= y1)
    && cables.every(({ a, b }) => a.x !== b.x || Math.abs(a.x - x) >= DROP_GAP || Math.max(a.y, b.y) <= y0 || Math.min(a.y, b.y) >= y1);
  /** Nearest clear x to `want` within lo..hi. */
  const clearX = (dev: Device, want: number, lo: number, hi: number, ys: number[]): number | undefined => {
    for (let k = 0; k <= hi - lo; k += 2) {
      const x = [want - k, want + k].find((c) => c >= lo && c <= hi && clear(c, ys, dev));
      if (x !== undefined) return x;
    }
    return undefined;
  };

  segs.forEach((seg, si) => {
    type PM = {
      device: string; port?: string; portLabel?: string; addr?: string;
      dx: number; yTop: number; yBottom: number;
    };
    const raw: PM[] = [];
    for (const mem of seg.members) {
      const d = byId.get(mem.device);
      if (d?.x == null || d.y == null || d.w == null || d.h == null) continue;
      const portObj = portOf(m, mem.device, mem.port);
      raw.push({
        device: mem.device,
        port: mem.port,
        portLabel: portObj?.name ?? mem.port,
        addr: hostOctet(mem.addr),
        dx: d.x,
        yTop: d.y - d.h / 2,
        yBottom: d.y + d.h / 2,
      });
    }
    const hasHost = raw.some((p) => byId.get(p.device)?.tier === "host");
    const placed = raw.filter((p) => shouldDrop(m, p.device, hasHost));
    if (!placed.length) return;

    placed.sort((a, b) => a.dx - b.dx || a.yBottom - b.yBottom || (a.port ?? "").localeCompare(b.port ?? ""));

    const maxBottom = Math.max(...placed.map((p) => p.yBottom));
    const minTop = Math.min(...placed.map((p) => p.yTop));

    // First segment (or hosts above mid): tube under hosts.
    // Later segments with hosts below previous content: tube above those hosts.
    const midY = placed.reduce((s, p) => s + (p.yTop + p.yBottom) / 2, 0) / placed.length;
    const hostsAreAbove = !banded || si === 0 || midY < (prevTubeBottom > 0 ? prevTubeBottom + 80 : Infinity);

    let tubeTop: number;
    let tubeBottom: number;
    if (hostsAreAbove) {
      tubeTop = Math.max((banded ? maxBottom : lowest) + BAND_GAP, prevTubeBottom + BAND_GAP);
      tubeBottom = tubeTop + TUBE_H;
    } else {
      // Tube sits above this segment's hosts; drops run down to clients.
      tubeBottom = minTop - BAND_GAP;
      tubeTop = tubeBottom - TUBE_H;
      // Keep stacked under previous tube
      if (tubeTop < prevTubeBottom + 24) {
        const shift = prevTubeBottom + 24 - tubeTop;
        tubeTop += shift;
        tubeBottom += shift;
      }
    }
    const y = (tubeTop + tubeBottom) / 2;
    prevTubeBottom = tubeBottom;

    const totals = new Map<string, number>();
    for (const p of placed) totals.set(p.device, (totals.get(p.device) ?? 0) + 1);
    const seen = new Map<string, number>();

    const drops: TubeDrop[] = [];
    placed.forEach((p) => {
      const nth = seen.get(p.device) ?? 0;
      seen.set(p.device, nth + 1);
      const total = totals.get(p.device) ?? 1;
      const fan = total > 1 ? (nth - (total - 1) / 2) * 12 : 0;
      const dev = byId.get(p.device)!, want = p.dx + fan;
      const ys = hostsAreAbove ? [p.yBottom, tubeTop] : [tubeBottom, p.yTop];
      const lo = dev.x! - dev.w! / 2 + 10, hi = dev.x! + dev.w! / 2 - 10;
      const straight = clearX(dev, want, lo, hi, ys);
      // Straight down if possible. Otherwise other cards fill the way: step out just
      // below this one and go round them, rather than running behind them.
      const step = p.yBottom + STEP_OUT + 4 * (dropXs.length % 2);
      const round = straight === undefined && hostsAreAbove
        ? clearX(dev, want, globalMinX - SIDE_PAD + 20, globalMaxX + SIDE_PAD - 20, [step, tubeTop]) : undefined;
      const x = straight ?? (round === undefined ? want : clearX(dev, want, lo, hi, [p.yBottom, step]) ?? want);
      dropXs.push(round ?? x);

      // Spur root always on the device where the drop attaches.
      const iface: Pt = { x, y: hostsAreAbove ? p.yBottom : p.yTop };
      const attachY = hostsAreAbove ? tubeTop : tubeBottom;
      const path: Pt[] = round === undefined ? [iface, { x, y: attachY }]
        : [iface, { x, y: step }, { x: round, y: step }, { x: round, y: attachY }];

      drops.push({
        device: p.device,
        port: p.port,
        portLabel: p.portLabel,
        addr: p.addr,
        path,
        spurRoot: iface,
        hostsAbove: hostsAreAbove,
      });
    });

    tubes.push({
      id: seg.id,
      name: seg.name,
      subnet: seg.subnet,
      color: colorAt(si),
      y,
      x1: globalMinX - SIDE_PAD,
      x2: globalMaxX + SIDE_PAD,
      drops,
    });
  });

  tubes.sort((a, b) => a.y - b.y);

  // ---- callouts ----
  const cards: LabelBox[] = m.devices.filter((d) => d.x != null && d.y != null)
    .map((d) => ({ x0: d.x! - d.w! / 2, x1: d.x! + d.w! / 2, y0: d.y! - d.h! / 2, y1: d.y! + d.h! / 2 }));
  const half = TUBE_H / 2;
  const boxes: LabelBox[] = tubes.map((t) => ({ x0: t.x1 - half, x1: t.x2 + half, y0: t.y - half, y1: t.y + half + (t.subnet ? 18 : 0) }));
  const space = new LabelSpace([...cards, ...boxes, ...avoid], [...cables, ...tubes.flatMap((t) => t.drops.flatMap((d) =>
    dropLines(d, `${t.id} ${d.device} ${d.port ?? ""}`)))]);
  for (const t of tubes) t.drops.forEach((d, i) => {
    const lines = calloutLines(d);
    if (!lines.length) return;
    const textW = Math.max(...lines.map((l) => l.length)) * 6.5, h = Math.max(FLAG_HALF * 2, lines.length * 12 + 2);
    const down = d.hostsAbove ? 1 : -1, room = Math.abs(d.path[d.path.length - 1].y - d.path[0].y) - h / 2 - 3;
    const options: { box: LabelBox; flag: { x: number; y: number; right: boolean } }[] = [];
    for (let dy = ARM_DY; dy === ARM_DY || dy <= room; dy += 8)
      for (const dx of [ARM_DX, 40, 22, 90, 120]) for (const right of i % 2 === 0 ? [true, false] : [false, true]) {
        const side = right ? 1 : -1, x = d.spurRoot.x + side * dx, y = d.spurRoot.y + down * dy, end = x + side * (textW + 9);
        options.push({ flag: { x, y, right }, box: { x0: Math.min(x, end) - 2, x1: Math.max(x, end) + 2, y0: y - h / 2, y1: y + h / 2 } });
      }
    // The arm must not run behind a card either.
    const armClear = ({ flag }: { flag: Pt }) => [0.2, 0.4, 0.6, 0.8].every((k) => {
      const x = d.spurRoot.x + (flag.x - d.spurRoot.x) * k, y = d.spurRoot.y + (flag.y - d.spurRoot.y) * k;
      return cards.every((c) => x <= c.x0 || x >= c.x1 || y <= c.y0 || y >= c.y1);
    });
    const open = options.filter(armClear);
    const { flag, box } = space.place(open.length ? open : options, `${t.id} ${d.device} ${d.port ?? ""}`);
    d.flag = flag;
    boxes.push(box);
    padL = Math.max(padL, globalMinX - box.x0 + 16);
    padR = Math.max(padR, box.x1 - globalMaxX + 16);
  });

  const bottom = tubes.length
    ? Math.max(...tubes.map((t) => t.y + TUBE_H / 2 + 40), ...m.devices.map((d) => (d.y ?? 0) + (d.h ?? 0) / 2 + 40))
    : 0;
  return { tubes, bottom, padL, padR, boxes };
}

export const dropLines = (d: TubeDrop, owner: string): LabelLine[] => d.path.slice(1).map((b, i) => ({ a: d.path[i], b, owner }));

const calloutLines = (d: TubeDrop): string[] => [d.portLabel, d.addr].filter((x): x is string => !!x);

export const hasTubes = (m: NetModel): boolean => resolveSegments(m).length > 0;

export function segmentAnnotatedPorts(m: NetModel): Set<string> {
  const out = new Set<string>();
  for (const s of resolveSegments(m)) {
    for (const mem of s.members) {
      if (mem.port) out.add(`${mem.device}.${mem.port}`);
    }
  }
  return out;
}

function drawTubeBody(t: TubeLayout, col: string, S: Theme): string[] {
  const out: string[] = [];
  const half = TUBE_H / 2;
  const y = t.y;
  out.push(
    `<rect x="${t.x1.toFixed(1)}" y="${(y - half).toFixed(1)}" width="${(t.x2 - t.x1).toFixed(1)}" ` +
    `height="${TUBE_H}" rx="${half}" fill="${S.bg}" stroke="${col}" stroke-width="1.9"/>`,
  );
  out.push(
    `<ellipse cx="${t.x1.toFixed(1)}" cy="${y.toFixed(1)}" rx="${(half * 0.5).toFixed(1)}" ry="${half.toFixed(1)}" ` +
    `fill="${S.bg}" stroke="${col}" stroke-width="1.6"/>`,
  );
  out.push(
    `<ellipse cx="${t.x2.toFixed(1)}" cy="${y.toFixed(1)}" rx="${(half * 0.5).toFixed(1)}" ry="${half.toFixed(1)}" ` +
    `fill="none" stroke="${col}" stroke-width="1.6"/>`,
  );
  const classLbl = t.subnet ?? t.name;
  out.push(
    `<text x="${((t.x1 + t.x2) / 2).toFixed(1)}" y="${(y + 4).toFixed(1)}" font-size="11.5" text-anchor="middle" ` +
    `fill="${col}" font-weight="700" font-family="${S.mono}" ` +
    `paint-order="stroke" stroke="${S.bg}" stroke-width="3.5" stroke-linejoin="round">${esc(classLbl)}</text>`,
  );
  if (t.subnet && t.name) {
    out.push(
      `<text x="${((t.x1 + t.x2) / 2).toFixed(1)}" y="${(y + half + 14).toFixed(1)}" font-size="9.5" text-anchor="middle" ` +
      `fill="${S.sub}" font-family="${S.mono}">${esc(t.name)}</text>`,
    );
  }
  return out;
}

export function drawTubesSvg(tubes: TubeLayout[], S: Theme): string[] {
  const out: string[] = [];
  for (const t of tubes) {
    const col = t.color;
    out.push(...drawTubeBody(t, col, S));

    for (const d of t.drops) {
      const a = d.path[0]!, b = d.path[d.path.length - 1]!;
      out.push(
        `<polyline points="${d.path.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="none" ` +
        `stroke="${col}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      out.push(`<circle cx="${b.x.toFixed(1)}" cy="${b.y.toFixed(1)}" r="2.5" fill="${col}"/>`);
      out.push(
        `<circle cx="${a.x.toFixed(1)}" cy="${a.y.toFixed(1)}" r="2.8" fill="${S.bg}" stroke="${col}" stroke-width="1.6"/>`,
      );

      const lines = calloutLines(d);
      if (!d.flag) continue;

      const root = d.spurRoot;
      const { x: barX, y: barMidY, right } = d.flag;
      const dir = right ? 1 : -1;
      out.push(
        `<line x1="${root.x.toFixed(1)}" y1="${root.y.toFixed(1)}" ` +
        `x2="${barX.toFixed(1)}" y2="${barMidY.toFixed(1)}" ` +
        `stroke="${col}" stroke-width="1.35" stroke-linecap="round"/>`,
      );
      out.push(
        `<line x1="${barX.toFixed(1)}" y1="${(barMidY - FLAG_HALF).toFixed(1)}" ` +
        `x2="${barX.toFixed(1)}" y2="${(barMidY + FLAG_HALF).toFixed(1)}" ` +
        `stroke="${col}" stroke-width="1.5" stroke-linecap="square"/>`,
      );
      const tx = barX + dir * 7;
      const anchor = right ? "start" : "end";
      const halo = `paint-order="stroke" stroke="${S.bg}" stroke-width="3.2" stroke-linejoin="round"`;
      const lineH = 12;
      const textTop = barMidY - ((lines.length - 1) * lineH) / 2;
      lines.forEach((line, li) => {
        const ty = textTop + li * lineH + 3.5;
        out.push(
          `<text x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" font-size="10.5" text-anchor="${anchor}" ` +
          `fill="${col}" font-weight="${li === 0 ? 700 : 600}" font-family="${S.mono}" ${halo}>${esc(line)}</text>`,
        );
      });
    }
  }
  return out;
}

export function expandHeightForTubes(baseH: number, tubes: TubesResult): number {
  if (!tubes.tubes.length) return baseH;
  return Math.max(baseH, tubes.bottom + 56);
}
