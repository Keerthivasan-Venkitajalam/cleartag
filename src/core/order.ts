import type { Box } from './text';

// Reading order from the layout, for pages whose drawing order is not the reading order (a
// two-column page drawn line by line across both columns, text boxes placed in any order).
// A recursive XY cut that reads columns before rows: a page is split at a vertical gutter when one
// runs through it, and otherwise into horizontal bands, where neighbouring bands that share a
// gutter stay together so a column is read to its end before the next one starts.

const GUTTER = 8;

interface Gutter {
  x0: number;
  x1: number;
}

/** The widest vertical strip, at least GUTTER wide, that no box crosses. */
function gutterOf(boxes: Box[], ids: number[]): Gutter | undefined {
  if (ids.length < 2) return undefined;
  const spans = ids.map((i) => [boxes[i].x0, boxes[i].x1] as [number, number]).sort((a, b) => a[0] - b[0]);
  let best: Gutter | undefined;
  let reach = spans[0][1];
  for (const [a, b] of spans.slice(1)) {
    if (a - reach >= GUTTER && (!best || a - reach > best.x1 - best.x0)) best = { x0: reach, x1: a };
    reach = Math.max(reach, b);
  }
  return best;
}

/** Horizontal bands, top to bottom: groups of boxes that overlap vertically. */
function bandsOf(boxes: Box[], ids: number[]): number[][] {
  const sorted = [...ids].sort((a, b) => boxes[b].y1 - boxes[a].y1);
  const bands: number[][] = [];
  let floor = Number.POSITIVE_INFINITY;
  for (const i of sorted) {
    if (bands.length && boxes[i].y1 > floor - 1) {
      bands.at(-1)!.push(i);
      floor = Math.min(floor, boxes[i].y0);
    } else {
      bands.push([i]);
      floor = boxes[i].y0;
    }
  }
  return bands;
}

function order(boxes: Box[], ids: number[], depth: number): number[] {
  if (ids.length <= 1 || depth > 30) return ids;
  const g = gutterOf(boxes, ids);
  if (g) {
    const left = ids.filter((i) => boxes[i].x1 <= g.x0 + 0.01);
    const right = ids.filter((i) => boxes[i].x1 > g.x0 + 0.01);
    return [...order(boxes, left, depth + 1), ...order(boxes, right, depth + 1)];
  }
  const bands = bandsOf(boxes, ids);
  if (bands.length > 1) {
    // Keep neighbouring bands that have the same columns together.
    const merged: number[][] = [];
    let last: { ids: number[]; g?: Gutter } | undefined;
    for (const band of bands) {
      const bg = gutterOf(boxes, band);
      if (last?.g && bg && bg.x0 < last.g.x1 && bg.x1 > last.g.x0) {
        last.ids.push(...band);
        last.g = { x0: Math.max(last.g.x0, bg.x0), x1: Math.min(last.g.x1, bg.x1) };
      } else {
        last = { ids: [...band], g: bg };
        merged.push(last.ids);
      }
    }
    if (merged.length > 1) return merged.flatMap((m) => order(boxes, m, depth + 1));
    // One region with columns that only line up band by band: split at the shared gutter.
    if (last?.g) {
      const gx = last.g.x0;
      const left = ids.filter((i) => boxes[i].x1 <= gx + 0.01);
      const right = ids.filter((i) => boxes[i].x1 > gx + 0.01);
      if (left.length && right.length) return [...order(boxes, left, depth + 1), ...order(boxes, right, depth + 1)];
    }
  }
  return [...ids].sort((a, b) => boxes[b].y1 - boxes[a].y1 || boxes[a].x0 - boxes[b].x0);
}

/** Indexes of the boxes in reading order by layout. */
export function layoutOrder(boxes: Box[]): number[] {
  return order(
    boxes,
    boxes.map((_, i) => i),
    0,
  );
}

/** How far an order is from 0, 1, 2…: the share of pairs that are swapped. */
export function disorder(order: number[]): number {
  const n = order.length;
  if (n < 2) return 0;
  let swapped = 0;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (order[i] > order[j]) swapped++;
  return swapped / ((n * (n - 1)) / 2);
}

/** Plain top-to-bottom, left-to-right order, row by row (how side-by-side label and text read). */
export function rowOrder(boxes: Box[]): number[] {
  return bandsOf(
    boxes,
    boxes.map((_, i) => i),
  ).flatMap((band) => [...band].sort((a, b) => boxes[a].x0 - boxes[b].x0));
}

/**
 * The layout order, when the drawing order is clearly wrong for this page; otherwise undefined.
 * The drawing order is kept when it is close to either sensible reading, column by column or row
 * by row: authoring programs usually get it right, side-by-side rows (a step and its description)
 * read across, and small differences (a figure drawn before its caption) are the author's choice.
 */
export function betterOrder(boxes: Box[]): number[] | undefined {
  if (boxes.length < 4) return undefined;
  const geo = layoutOrder(boxes);
  const rows = rowOrder(boxes);
  if (disorder(geo) <= 0.15 || disorder(rows) <= 0.15) return undefined;
  return geo;
}
