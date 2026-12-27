/**
 * NetScript label placement — keeps small labels (speeds, port names, bond names,
 * address callouts) off cards and off each other.
 *
 * Each label offers candidate positions, best first. The first one that is clear
 * wins; when none is, the one that hides least. Covering another cable is allowed
 * but avoided, because a pill over the wrong line reads as that line's label.
 */
import type { Pt } from "./model.ts";

export interface LabelBox { x0: number; y0: number; x1: number; y1: number; }
export interface LabelLine { a: Pt; b: Pt; owner: string; }

export const boxAt = (cx: number, cy: number, w: number, h: number): LabelBox =>
  ({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 });

const LABEL_CLEAR = 1;

export class LabelSpace {
  readonly taken: LabelBox[];
  readonly lines: LabelLine[];
  constructor(taken: LabelBox[], lines: LabelLine[]) { this.taken = [...taken]; this.lines = lines; }

  /** Area of `b` hidden by, or hiding, something already placed. */
  private covered(b: LabelBox): number {
    return this.taken.reduce((sum, t) => sum
      + Math.max(0, Math.min(b.x1, t.x1) - Math.max(b.x0, t.x0) + LABEL_CLEAR)
      * Math.max(0, Math.min(b.y1, t.y1) - Math.max(b.y0, t.y0) + LABEL_CLEAR), 0);
  }

  private crossed(b: LabelBox, owner: string): number {
    return this.lines.filter(({ a, b: z, owner: o }) => o !== owner
      && Math.max(a.x, z.x) > b.x0 && Math.min(a.x, z.x) < b.x1
      && Math.max(a.y, z.y) > b.y0 && Math.min(a.y, z.y) < b.y1).length;
  }

  /** Pick a candidate and reserve its box. `owner` names the line the label belongs to. */
  place<T extends { box: LabelBox }>(candidates: T[], owner = ""): T {
    let best = candidates[0], bestArea = Infinity, bestLines = Infinity;
    for (const c of candidates) {
      const area = this.covered(c.box);
      if (area > bestArea) continue;
      const lines = this.crossed(c.box, owner);
      if (area < bestArea || lines < bestLines) { best = c; bestArea = area; bestLines = lines; }
      if (!area && !lines) break;
    }
    this.taken.push(best.box);
    return best;
  }
}
