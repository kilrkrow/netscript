/** NetScript renderer — positioned model + theme → SVG string. */
import type { NetModel, Port, Speed, Pt } from "./model.ts";
import { escapeXml as esc } from "./model.ts";
import type { Theme } from "./themes.ts";
import { resolveTheme } from "./themes.ts";
import { GLYPH, KIND_COLOR } from "./glyphs.ts";
import { layoutModel } from "./layout.ts";
import { buildRoutes, segments, offsetPts, pathD } from "./router.ts";
import { LabelSpace, boxAt, type LabelBox } from "./labels.ts";
import {
  vlanColorIndex, vlansOnLink, bondKey, portOf, bondForPort,
} from "./logical.ts";
import { layoutTubes, drawTubesSvg, expandHeightForTubes, hasTubes, segmentAnnotatedPorts, dropLines } from "./tube.ts";

const SPEED_ORDER: Speed[] = ["1G", "10G", "25G", "40G", "100G", "LAG"];

/** Unit direction of the segment that leaves an endpoint (toward the device). */
function endDir(pts: Pt[], which: "a" | "b"): Pt {
  const [p, q] = which === "a" ? [pts[0], pts[1]] : [pts[pts.length - 1], pts[pts.length - 2]];
  const dx = q.x - p.x, dy = q.y - p.y, len = Math.hypot(dx, dy) || 1;
  return { x: dx / len, y: dy / len };
}

export function renderModel(m: NetModel, themeName: string | Theme = "clean"): string {
  const S = typeof themeName === "string" ? resolveTheme(themeName) : themeName;
  const mode = S.mode ?? "physical";
  const logical = mode === "logical" || mode === "hybrid";
  const showCables = mode !== "logical"; // logical hides raw cabling; hybrid keeps it
  const laid = layoutModel(m);
  let { W, H, zones } = laid;
  const id = new Map(m.devices.map((d) => [d.id, d]));
  const routes = buildRoutes(m);
  const allSegs = routes.map((p) => segments(p));

  // logical projection (only computed when needed)
  const vlanIdx = logical ? vlanColorIndex(m) : new Map<number, number>();
  const vpal = S.vlanPalette ?? ["#2563eb"];
  const vlanColor = (vid: number) => vpal[(vlanIdx.get(vid) ?? 0) % vpal.length];

  const cableOf = (i: number) => `cable ${i}`;
  const cables = allSegs.flatMap((ss, i) => ss.map((s) => ({ a: { x: s.x1, y: s.y1 }, b: { x: s.x2, y: s.y2 }, owner: cableOf(i) })));
  const zoneNames = zones.map((z): LabelBox => ({ x0: z.x, y0: z.y - 19, x1: z.x + 12 + z.label.length * 8.8, y1: z.y - 3 }));

  // Ethernet tubes: explicit segments, or derived from VLANs-with-subnet in
  // logical/hybrid. Physical-only models still draw tubes if authored.
  const drawTubeLayer = hasTubes(m) && (logical || !!m.segments?.length);
  const tubeColor = (i: number) => vpal[i % vpal.length];
  const tubePack = drawTubeLayer
    ? layoutTubes(m, tubeColor, zoneNames, cables)
    : { tubes: [] as ReturnType<typeof layoutTubes>["tubes"], bottom: 0, padL: 0, padR: 0, boxes: [] };
  let shiftX = tubePack.padL ?? 0;
  if (tubePack.tubes.length) {
    H = expandHeightForTubes(H, tubePack);
    const minX = Math.min(...tubePack.tubes.map((t) => t.x1));
    const maxX = Math.max(...tubePack.tubes.map((t) => t.x2));
    // Infinite paper: grow for side risers, tube extent, and callout text.
    W = Math.max(W, maxX + 24) - Math.min(0, minX - 24);
    W += shiftX + (tubePack.padR ?? 0);
  }

  // ---- labels ----
  // Placed before anything is drawn, because they can widen the canvas. Least
  // movable first: port names sit at a port, speeds can slide along their cable.
  const space = new LabelSpace(
    [
      ...m.devices.map((d) => boxAt(d.x!, d.y!, d.w!, d.h!)), ...tubePack.boxes,
      ...zoneNames,
    ],
    [...cables, ...tubePack.tubes.flatMap((t) => t.drops.flatMap((d) => dropLines(d, `drop ${d.device}`)))],
  );
  const chips: string[] = [], pills: string[] = [], overlay: string[] = [];

  // In logical/hybrid, bonded member links collapse to one line, drawn once.
  const drawnBond = new Set<string>();
  const collapsed = m.links.map((l) => {
    const bk = logical ? bondKey(m, l) : null;
    if (!bk) return false;
    const again = drawnBond.has(bk);
    drawnBond.add(bk);
    return again;
  });

  // Port names (PHYSICAL documentation; on whenever portCallouts): a small chip on
  // the cable, just outside the device. Skipped in pure-logical (cabling is hidden).
  // Visio rule: if this port already has a segment/tube callout (eth3 / .1 on
  // the object→bus drop), do NOT also chip it on the L1 cable — one fact, one mark.
  if (S.portCallouts && showCables) {
    const segPorts = tubePack.tubes.length ? segmentAnnotatedPorts(m) : new Set<string>();
    const addressed = new Set<Port>();
    m.links.forEach((l, i) => {
      if (collapsed[i]) return;
      const pts = routes[i];
      for (const which of ["a", "b"] as const) {
        const devId = which === "a" ? l.a : l.b;
        const portId = which === "a" ? l.aPort : l.bPort;
        const p = portOf(m, devId, portId);
        if (!p || segPorts.has(`${devId}.${portId}`)) continue;
        const [end, next] = which === "a" ? [pts[0], pts[1]] : [pts[pts.length - 1], pts[pts.length - 2]];
        const dir = endDir(pts, which), run = Math.hypot(next.x - end.x, next.y - end.y);
        const bond = logical ? bondForPort(m, devId, portId) : undefined;
        const accent = bond ? S.speedColor.LAG : (S.chipStroke ?? S.sub);
        // A port has one address however many cables name it, so state it once.
        const sub = logical && !addressed.has(p) ? (p.addr ?? bond?.id) : undefined;
        addressed.add(p);
        const tw = Math.max(18, 6.2 * p.name.length + 8, sub ? 4.8 * sub.length + 4 : 0), th = sub ? 24 : 14;
        const first = (dir.x ? tw / 2 : th / 2) + 5;
        const options: { box: LabelBox }[] = [];
        for (const side of [0, 1, -1, 2, -2]) for (let k = first; k === first || k < run; k += 6)
          options.push({ box: boxAt(end.x + dir.x * k + dir.y * side * (tw / 2 + 4), end.y + dir.y * k + dir.x * side * (th / 2 + 4), tw, th) });
        const { box } = space.place(options, cableOf(i));
        const cx = (box.x0 + box.x1) / 2, cy = box.y0 + 7;
        const w = 6.2 * p.name.length + 8;
        chips.push(`<rect x="${(cx - w / 2).toFixed(1)}" y="${(cy - 6.5).toFixed(1)}" width="${w.toFixed(1)}" height="13" rx="3" fill="${S.bg}" stroke="${accent}" stroke-width="1"/>`);
        chips.push(`<text x="${cx.toFixed(1)}" y="${(cy + 2.5).toFixed(1)}" font-size="8" text-anchor="middle" fill="${accent}" font-weight="700" font-family="${S.mono}">${esc(p.name)}</text>`);
        if (sub) chips.push(`<text x="${cx.toFixed(1)}" y="${(cy + 14).toFixed(1)}" font-size="7.5" text-anchor="middle" fill="${S.sub}" font-family="${S.mono}" paint-order="stroke" stroke="${S.bg}" stroke-width="3" stroke-linejoin="round">${esc(sub)}</text>`);
      }
    });
  }

  // Bond bracket + logical interface name beside the owning device.
  if (logical) for (const bnd of m.bonds ?? []) {
    const dev = id.get(bnd.device);
    if (!dev) continue;
    const lbl = bnd.mode ? `${bnd.id} · ${bnd.mode}` : bnd.id, tw = 6.6 * lbl.length + 10;
    const x = dev.x!, y = dev.y!, hw = dev.w! / 2, hh = dev.h! / 2;
    const beside = [0, -16, 16].flatMap((dy) => [-1, 1].map((side) => ({ side, box: boxAt(x + side * (hw + 18 + tw / 2), y + dy + 0.5, tw, 15) })));
    const around = [14, 30, 46, 62].flatMap((k) => [1, -1].flatMap((v) => [0, 30, -30, 60, -60].map((dx) => ({ side: 0, box: boxAt(x + dx, y + v * (hh + k), tw, 15) }))));
    const { side, box } = space.place([...beside, ...around], `drop ${dev.id}`);
    const col = S.speedColor.LAG, bx = x + side * (hw + 8);
    if (side) overlay.push(`<path d="M ${bx.toFixed(1)},${(y - 12).toFixed(1)} q ${side * 5},0 ${side * 5},5 v 14 q 0,5 ${side * -5},5" fill="none" stroke="${col}" stroke-width="1.4"/>`);
    overlay.push(`<rect x="${box.x0.toFixed(1)}" y="${box.y0.toFixed(1)}" width="${tw.toFixed(1)}" height="15" rx="7" fill="${S.bg}" stroke="${col}" stroke-width="1"/>`);
    overlay.push(`<text x="${((box.x0 + box.x1) / 2).toFixed(1)}" y="${(box.y0 + 10.5).toFixed(1)}" font-size="9" text-anchor="middle" fill="${col}" font-weight="700" font-family="${S.mono}">${esc(lbl)}</text>`);
  }

  // Speed pills on trunks (hosts and uplinks rely on the legend colour), and LAG tags.
  if (showCables) m.links.forEach((l, i) => {
    const pts = routes[i];
    const named = l.klass === "e2c" || l.klass === "wan" || (l.klass === "peer" && pts.length === 2);
    if (collapsed[i] || !(named || l.bond)) return;
    const label = l.bond && l.speed !== "LAG" ? `${l.speed} LAG` : l.speed;
    const tw = 7.0 * label.length + 12;
    // Start on the run that meets the lower device, whichever end that is.
    const runs = pts.slice(1).map((q, k) => [pts[k], q] as const);
    if (pts[0].y > pts[pts.length - 1].y) runs.reverse();
    runs.reverse();
    // On the cable if there is room anywhere along it, otherwise right beside it.
    const options = [0, 1, -1, 2, -2, 3, -3].flatMap((side) => runs.flatMap(([p, q]) => [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9].map((k) => {
      const flat = p.y === q.y;
      const x = p.x + (q.x - p.x) * k + (flat ? 0 : side * (tw / 2 + 4)), y = p.y + (q.y - p.y) * k + (flat ? side * 13 : 0);
      return { x, y, box: boxAt(x, y, tw, 16) };
    })));
    const { x, y } = space.place(options, cableOf(i));
    if (S.pill) pills.push(`<rect x="${(x - tw / 2).toFixed(1)}" y="${(y - 8).toFixed(1)}" width="${tw.toFixed(1)}" height="16" rx="8" fill="${S.pillFill}" stroke="${S.pillStroke}" stroke-width="1"/>`);
    // Without a pill behind it, the text needs a halo to stay readable on its cable.
    const halo = S.pill ? "" : ` paint-order="stroke" stroke="${S.bg}" stroke-width="4" stroke-linejoin="round"`;
    pills.push(`<text x="${x.toFixed(1)}" y="${(y + 3).toFixed(1)}" font-size="10" text-anchor="middle" fill="${S.speedText || (S.speedColor[l.speed] ?? S.link)}" font-weight="600" font-family="${S.mono}"${halo}>${esc(label)}</text>`);
  });

  // When tubes are drawn, the bus *is* the subnet badge — skip floating
  // VLAN pills so we don't double-label the same segment.
  if (logical && !tubePack.tubes.length) for (const v of m.vlans ?? []) {
    const pts = v.members.map((mem) => id.get(mem.device)).filter((d) => d !== undefined);
    if (!pts.length) continue;
    const mx = pts.reduce((s, d) => s + d.x!, 0) / pts.length, my = pts.reduce((s, d) => s + d.y!, 0) / pts.length;
    const lbl = v.subnet ? `VLAN ${v.id} · ${v.subnet}` : `VLAN ${v.id} · ${v.name}`;
    const tw = 6.4 * lbl.length + 16;
    const options = Array.from({ length: 30 }, (_, k) => k * 10)
      .flatMap((r) => [[0, r], [0, -r], [r, 0], [-r, 0], [r, r], [-r, r]].map(([dx, dy]) => ({ box: boxAt(mx + dx, my + dy, tw, 18) })))
      .filter(({ box }) => box.y0 > 4 && box.y1 < H - 60);
    const { box } = space.place(options, "");
    const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2, col = vlanColor(v.id);
    overlay.push(`<rect x="${(cx - tw / 2).toFixed(1)}" y="${(cy - 9).toFixed(1)}" width="${tw.toFixed(1)}" height="18" rx="9" fill="${S.bg}" stroke="${col}" stroke-width="1.3" fill-opacity="0.96"/>`);
    overlay.push(`<circle cx="${(cx - tw / 2 + 11).toFixed(1)}" cy="${cy.toFixed(1)}" r="3.4" fill="${col}"/>`);
    overlay.push(`<text x="${(cx + 6).toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" font-size="9.5" text-anchor="middle" fill="${S.text}" font-weight="600" font-family="${S.mono}">${esc(lbl)}</text>`);
  }

  // ---- canvas: room for the labels, and for the legend beside the title block ----
  const legend = logical && m.vlans?.length
    ? { head: "VLANS", x: 174, items: [...m.vlans].sort((a, b) => a.id - b.id).map((v) => ({ text: `${v.id} ${v.name}`, color: vlanColor(v.id) })) }
    : { head: "LINK SPEED", x: 202, items: SPEED_ORDER.filter((s) => m.links.some((l) => l.speed === s)).map((s) => ({ text: s as string, color: S.speedColor[s] })) };
  const itemW = (text: string) => Math.max(legend.head === "VLANS" ? 0 : 92, 42 + 6.4 * text.length);
  const legendEnd = legend.x + legend.items.reduce((s, it) => s + itemW(it.text), 0);
  const layerTag = mode === "logical" ? "LOGICAL L2/L3" : mode === "hybrid" ? "HYBRID L1+L2/L3" : "PHYSICAL L1";
  const titleLine = `${m.title.toUpperCase()} · ${layerTag}`;
  const blockW = Math.max(236, 6.9 * titleLine.length + 16);
  const labelMin = Math.min(...space.taken.map((b) => b.x0)), labelMax = Math.max(...space.taken.map((b) => b.x1));
  const grow = Math.ceil(Math.max(0, 12 - labelMin - shiftX));
  shiftX += grow;
  W = Math.ceil(Math.max(W + grow, shiftX + labelMax + 12, shiftX + legendEnd + (S.titleBlock ? blockW + 32 : 16)));

  const out: string[] = [`<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" font-family="${S.font}">`];

  if (S.shadow)
    out.push('<defs><filter id="sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="1.5" stdDeviation="2.2" flood-color="#0f172a" flood-opacity="0.16"/></filter></defs>');
  out.push(`<rect width="${W}" height="${H}" fill="${S.bg}"/>`);
  if (S.grid)
    out.push(`<defs><pattern id="grd" width="28" height="28" patternUnits="userSpaceOnUse"><path d="M28 0H0V28" fill="none" stroke="${S.grid}" stroke-width="1"/></pattern></defs><rect width="${W}" height="${H}" fill="url(#grd)"/>`);

  // Shift content when left risers need margin (topology coords stay layout-native).
  if (shiftX) out.push(`<g transform="translate(${shiftX},0)">`);

  // zones
  for (const z of zones) {
    out.push(`<rect x="${z.x.toFixed(1)}" y="${z.y.toFixed(1)}" width="${z.w.toFixed(1)}" height="${z.h.toFixed(1)}" rx="13" fill="${S.zoneFill}" stroke="${S.zoneStroke}" stroke-width="1.2"/>`);
    out.push(`<text x="${(z.x + 6).toFixed(1)}" y="${(z.y - 7).toFixed(1)}" font-size="11.5" fill="${S.zoneText}" font-weight="700" letter-spacing="1.8" font-family="${S.mono}">${esc(z.label)}</text>`);
  }

  // ---- links ----
  // In logical/hybrid we colour by VLAN and collapse bonded member pairs into a
  // single logical link; in physical we keep the v0.1 speed-coloured cabling.
  m.links.forEach((l, i) => {
    if (collapsed[i]) return;
    const vlans = logical ? vlansOnLink(m, l) : [];
    const bk = logical ? bondKey(m, l) : null;

    // colour: physical → speed; logical → first VLAN (else fall back to speed)
    const col = logical && vlans.length ? vlanColor(vlans[0].id) : (S.speedColor[l.speed] ?? S.link);
    const isBond = l.bond || (logical && !!bk);
    const lw = S.linkW * (l.speed === "100G" ? 1.7 : 1) * (logical && isBond ? 1.5 : 1);

    if (!showCables && !logical) return;

    if (isBond && !logical) {
      // physical bond: offset parallel pair
      for (const off of [-2.4, 2.4])
        out.push(`<path d="${pathD(offsetPts(routes[i], off), i, allSegs, S.jumps)}" fill="none" stroke="${col}" stroke-width="${S.linkW}" stroke-linecap="round" stroke-linejoin="round"/>`);
    } else if (logical && bk) {
      // logical: single thicker link for the whole bond
      out.push(`<path d="${pathD(routes[i], i, allSegs, S.jumps)}" fill="none" stroke="${col}" stroke-width="${lw.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="${mode === "hybrid" ? 0.92 : 1}"/>`);
    } else {
      out.push(`<path d="${pathD(routes[i], i, allSegs, S.jumps)}" fill="none" stroke="${col}" stroke-width="${lw.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="${mode === "hybrid" && vlans.length ? 0.92 : 1}"/>`);
    }
    if (S.endDots && showCables) for (const e of [routes[i][0], routes[i][routes[i].length - 1]])
      out.push(`<circle cx="${e.x.toFixed(1)}" cy="${e.y.toFixed(1)}" r="2.3" fill="${col}"/>`);
  });

  out.push(...pills, ...chips);

  // ---- Ethernet tubes (under cards so drops tuck under device bottoms) ----
  if (tubePack.tubes.length) out.push(...drawTubesSvg(tubePack.tubes, S));

  // ---- nodes ----
  // Label must fit inside the card: size comes from layout; still ellipsize as a belt.
  const fitInBox = (label: string, maxW: number, px = 11.5): string => {
    const charW = px * 0.58;
    const maxChars = Math.max(1, Math.floor(maxW / charW));
    if (label.length <= maxChars) return label;
    if (maxChars <= 1) return "…";
    return label.slice(0, maxChars - 1) + "…";
  };
  for (const d of m.devices) {
    const cx = d.x!, cy = d.y!, w = d.w!, h = d.h!, kc = KIND_COLOR[d.kind];
    const filt = S.shadow ? ' filter="url(#sh)"' : "";
    const x0 = cx - w / 2, y0 = cy - h / 2;
    const clipId = `c_${d.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    out.push(`<clipPath id="${clipId}"><rect x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${w}" height="${h}" rx="${S.radius}"/></clipPath>`);
    out.push(`<rect x="${x0.toFixed(1)}" y="${y0.toFixed(1)}" width="${w}" height="${h}" rx="${S.radius}" fill="${S.cardFill}" stroke="${S.cardStroke}" stroke-width="${S.cardStrokeW}"${filt}/>`);
    const gx = x0 + 19;
    const hasMgmt = S.showMgmt && !!d.mgmt;   // only managed gear carries one
    const textMax = w - 38; // chrome: glyph + right pad
    const label = fitInBox(d.label, textMax);
    out.push(`<g clip-path="url(#${clipId})">`);
    out.push(GLYPH[d.kind](gx, cy - (hasMgmt ? 6 : 0), 15, S.chipStroke ?? kc, "none", 1.4));
    const ty = hasMgmt ? cy - 4 : cy + 1;
    out.push(`<text x="${(gx + 15).toFixed(1)}" y="${ty.toFixed(1)}" font-size="11.5" fill="${S.text}" font-weight="600" dominant-baseline="middle">${esc(label)}</text>`);
    if (hasMgmt) {
      const mgmt = fitInBox(d.mgmt!, textMax, 9);
      out.push(`<text x="${(gx + 15).toFixed(1)}" y="${(cy + 10).toFixed(1)}" font-size="9" fill="${S.sub}" font-family="${S.mono}">${esc(mgmt)}</text>`);
    }
    out.push(`</g>`);
  }

  out.push(...overlay);

  // ---- legend ----
  const ly = H - 35;
  let lx = legend.x;
  if (legend.items.length) out.push(`<text x="110" y="${ly}" font-size="11" fill="${S.sub}" font-weight="700" font-family="${S.mono}">${legend.head}</text>`);
  for (const { text, color } of legend.items) {
    out.push(`<line x1="${lx.toFixed(1)}" y1="${ly - 3}" x2="${(lx + 22).toFixed(1)}" y2="${ly - 3}" stroke="${color}" stroke-width="3.3" stroke-linecap="round"/>`);
    out.push(`<text x="${(lx + 28).toFixed(1)}" y="${ly}" font-size="10" fill="${S.sub}" font-family="${S.mono}">${esc(text)}</text>`);
    lx += itemW(text);
  }

  if (S.titleBlock) {
    const nodes = m.devices.length, links = m.links.length;
    const tubesN = tubePack.tubes.length;
    const tubeTag = tubesN ? ` · ${tubesN} TUBE${tubesN === 1 ? "" : "S"}` : "";
    // Title block is in content space (inside the shift group when present).
    const tbX = W - shiftX - blockW - 16;
    out.push(`<rect x="${tbX}" y="${H - 70}" width="${blockW.toFixed(1)}" height="54" fill="none" stroke="${S.cardStroke}" stroke-width="1.1"/>`);
    out.push(`<line x1="${tbX}" y1="${H - 50}" x2="${W - shiftX - 16}" y2="${H - 50}" stroke="${S.cardStroke}" stroke-width="1.1"/>`);
    out.push(`<text x="${tbX + 8}" y="${H - 55}" font-size="9.5" fill="${S.sub}" font-family="${S.mono}" letter-spacing="1">${esc(titleLine)}</text>`);
    out.push(`<text x="${tbX + 8}" y="${H - 34}" font-size="9" fill="${S.sub}" font-family="${S.mono}">${nodes} NODE${nodes === 1 ? "" : "S"} · ${links} LINK${links === 1 ? "" : "S"}${tubeTag} · REV A · NTS</text>`);
  }

  if (shiftX) out.push("</g>");
  out.push("</svg>");
  return out.join("\n");
}
