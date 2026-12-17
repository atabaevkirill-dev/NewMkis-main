/**
 * Alignment of the two pictures: where the thermal picture (CAM 02) lies in the optical one (CAM 01).
 *
 * The cameras have different lenses, sensors and spectra, so brightness cannot be compared. What the two
 * pictures share is where the edges are: outlines of buildings, frames, targets. Each picture becomes an
 * edge-strength map, and the thermal map is searched in the optical one for the scale (optical pixels per
 * thermal pixel; the zoom of CAM 01 is not known here) and the shift at which they correlate best. The
 * search runs coarse to fine over a pyramid of maps, so a wide search stays cheap and the end is exact.
 *
 * The optical map is only ever built for the part of it the thermal map can overlap (a window around the
 * search area): with a wide optical view and a narrow thermal one the whole optical map at the thermal
 * pixel size would be millions of pixels.
 *
 * No dependencies: it runs in a worker and under Node (see scripts/registration-check.mjs).
 */

/** A grey picture: one float per pixel. */
export interface Gray {
  width: number;
  height: number;
  data: Float32Array;
}

/** Where the thermal picture lies in the optical one, in the pixels the two pictures were given in. */
export interface Match {
  /** Optical pixels per thermal pixel. */
  scale: number;
  /** Position of the thermal picture's top-left corner in the optical picture, in thermal pixels (thermal pixel p → optical (p + shift) · scale). */
  shiftX: number;
  shiftY: number;
  /** Correlation of the edge maps at the match, −1…1. */
  score: number;
  /** Best correlation found at a very different scale, or −1 when none was tried: the match is only as sure as it stands above this. */
  rival: number;
}

export interface SearchOptions {
  /** Scale range to search, optical pixels per thermal pixel. */
  scaleMin: number;
  scaleMax: number;
  /** The result of the last search: only its neighbourhood is searched again. */
  hint?: Match | null;
  /** Largest distance between the picture centres, in thermal picture widths. */
  reach?: number;
}

export interface EdgePyramid {
  /** Edge maps at full, 1/2, 1/4 and 1/8 of the size the picture was given in (averaged down, not recomputed). */
  levels: Gray[];
  /** The coarsest map without its slow variation: what the coarse search correlates. */
  coarse: Gray;
}

const LEVELS = 4;
/** Step between the scales tried in the coarse search, and the finer steps of the refinement per level. */
const COARSE_STEP = 1.09;
const REFINE_STEP = [1.012, 1.025, 1.05];
const REFINE_RADIUS = 3;
/** Window of the mean subtracted from an edge map, in the pixels of its own level. */
const HIGHPASS_RADIUS = 4;
/** Less of the smaller picture than this overlapping is not a match. */
const MIN_OVERLAP = 0.4;
const MIN_AREA = 48;
const CANDIDATES = 4;

export function grayFromRgba(rgba: ArrayLike<number>, width: number, height: number): Gray {
  const data = new Float32Array(width * height);
  for (let i = 0, j = 0; i < data.length; i += 1, j += 4) data[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
  return { width, height, data };
}

/** Mean of every 2×2 block. */
export function downsample(source: Gray): Gray {
  const width = source.width >> 1;
  const height = source.height >> 1;
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = 2 * y * source.width + 2 * x;
      data[y * width + x] = 0.25 * (source.data[i] + source.data[i + 1] + source.data[i + source.width] + source.data[i + source.width + 1]);
    }
  }
  return { width, height, data };
}

/**
 * Edge strength: gradient magnitude of the lightly blurred picture, square-rooted so that many weak edges
 * count as much as a few strong ones. The sign of the gradient is dropped, so an inverted contrast (white-hot
 * against black-hot, a dark object seen bright) gives the same map.
 */
export function edgeMap(source: Gray): Gray {
  const { width, height } = source;
  const blurred = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let sum = 0;
      let count = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          sum += source.data[yy * width + xx];
          count += 1;
        }
      }
      blurred[y * width + x] = sum / count;
    }
  }
  const data = new Float32Array(width * height);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const gx = blurred[i - width + 1] + 2 * blurred[i + 1] + blurred[i + width + 1] - blurred[i - width - 1] - 2 * blurred[i - 1] - blurred[i + width - 1];
      const gy = blurred[i + width - 1] + 2 * blurred[i + width] + blurred[i + width + 1] - blurred[i - width - 1] - 2 * blurred[i - width] - blurred[i - width + 1];
      data[i] = Math.sqrt(Math.hypot(gx, gy));
    }
  }
  return { width, height, data };
}

const rectangle = (table: Float64Array, stride: number, x0: number, y0: number, x1: number, y1: number) =>
  table[y1 * stride + x1] - table[y0 * stride + x1] - table[y1 * stride + x0] + table[y0 * stride + x0];

/**
 * The map without its slow variation: every value minus the mean of its surroundings. Smooth maps of edge
 * density correlate at almost any shift and scale, which would drown the true match at the coarse levels;
 * what is left is where the edges are, not how many there are in the neighbourhood.
 */
export function highpass(source: Gray, radius: number): Gray {
  const { width, height } = source;
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1));
  for (let y = 0; y < height; y += 1) {
    let row = 0;
    for (let x = 0; x < width; x += 1) {
      row += source.data[y * width + x];
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + row;
    }
  }
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(width, x + radius + 1);
      const mean = rectangle(sum, stride, x0, y0, x1, y1) / ((x1 - x0) * (y1 - y0));
      data[y * width + x] = source.data[y * width + x] - mean;
    }
  }
  return { width, height, data };
}

export function edgePyramid(picture: Gray): EdgePyramid {
  const levels = [edgeMap(picture)];
  for (let level = 1; level < LEVELS; level += 1) levels.push(downsample(levels[level - 1]));
  return { levels, coarse: highpass(levels[LEVELS - 1], HIGHPASS_RADIUS) };
}

/**
 * A map with prefix sums of its values and of their squares ((width + 1) × (height + 1)), so that the mean and
 * variance over any rectangle cost four reads. A map may be a window of a larger picture: `ox`, `oy` is where
 * it lies in that picture and `width`, `height` the size of the whole picture.
 */
interface Summed {
  map: Gray;
  sum: Float64Array;
  square: Float64Array;
  ox: number;
  oy: number;
  width: number;
  height: number;
}

function summed(map: Gray, ox = 0, oy = 0, width = map.width, height = map.height): Summed {
  const stride = map.width + 1;
  const sum = new Float64Array(stride * (map.height + 1));
  const square = new Float64Array(stride * (map.height + 1));
  for (let y = 0; y < map.height; y += 1) {
    let rowSum = 0;
    let rowSquare = 0;
    for (let x = 0; x < map.width; x += 1) {
      const value = map.data[y * map.width + x];
      rowSum += value;
      rowSquare += value * value;
      sum[(y + 1) * stride + x + 1] = sum[y * stride + x + 1] + rowSum;
      square[(y + 1) * stride + x + 1] = square[y * stride + x + 1] + rowSquare;
    }
  }
  return { map, sum, square, ox, oy, width, height };
}

/** A rectangle of the scaled picture, in its pixels; clipped to the picture. */
interface Frame {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Size of the map seen from `scale` times as far. */
const scaledSize = (source: Summed, scale: number) => ({ width: Math.max(1, Math.floor(source.map.width / scale)), height: Math.max(1, Math.floor(source.map.height / scale)) });

/**
 * The map seen from `scale` times as far: every output pixel is the mean of a scale × scale cell of the input.
 * Only the part inside `frame` is built (all of it without one).
 */
function resample(source: Summed, scale: number, frame?: Frame): Summed {
  const { map, sum } = source;
  const stride = map.width + 1;
  const whole = scaledSize(source, scale);
  const x0 = frame ? Math.max(0, Math.min(whole.width, Math.floor(frame.x0))) : 0;
  const y0 = frame ? Math.max(0, Math.min(whole.height, Math.floor(frame.y0))) : 0;
  const x1 = frame ? Math.max(x0, Math.min(whole.width, Math.ceil(frame.x1))) : whole.width;
  const y1 = frame ? Math.max(y0, Math.min(whole.height, Math.ceil(frame.y1))) : whole.height;
  const width = x1 - x0;
  const height = y1 - y0;
  // Sampling the prefix sums between their grid points makes the cells fractional.
  const at = (x: number, y: number) => {
    const fx = Math.min(map.width, Math.max(0, x));
    const fy = Math.min(map.height, Math.max(0, y));
    const gx = Math.min(map.width - 1, Math.floor(fx));
    const gy = Math.min(map.height - 1, Math.floor(fy));
    const tx = fx - gx;
    const ty = fy - gy;
    return (
      sum[gy * stride + gx] * (1 - tx) * (1 - ty) + sum[gy * stride + gx + 1] * tx * (1 - ty) + sum[(gy + 1) * stride + gx] * (1 - tx) * ty + sum[(gy + 1) * stride + gx + 1] * tx * ty
    );
  };
  const data = new Float32Array(width * height);
  const cell = Math.max(scale, 1);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cx = (x0 + x + 0.5) * scale;
      const cy = (y0 + y + 0.5) * scale;
      const left = cx - cell / 2;
      const top = cy - cell / 2;
      const right = cx + cell / 2;
      const bottom = cy + cell / 2;
      data[y * width + x] = (at(right, bottom) - at(left, bottom) - at(right, top) + at(left, top)) / (cell * cell);
    }
  }
  return summed({ width, height, data }, x0, y0, whole.width, whole.height);
}

/** Correlation of `b` laid at (`sx`, `sy`) over `a`, on the area where they overlap; −2 when they overlap too little. */
function correlation(a: Summed, b: Summed, sx: number, sy: number): number {
  // The overlap in the pixels of `b`.
  const x0 = Math.max(0, a.ox - sx);
  const y0 = Math.max(0, a.oy - sy);
  const x1 = Math.min(b.map.width, a.ox + a.map.width - sx);
  const y1 = Math.min(b.map.height, a.oy + a.map.height - sy);
  if (x1 <= x0 || y1 <= y0) return -2;
  const count = (x1 - x0) * (y1 - y0);
  if (count < MIN_AREA || count < MIN_OVERLAP * Math.min(a.width * a.height, b.map.width * b.map.height)) return -2;
  const strideA = a.map.width + 1;
  const strideB = b.map.width + 1;
  // The same area in the pixels of the window `a` holds.
  const ax0 = x0 + sx - a.ox;
  const ay0 = y0 + sy - a.oy;
  const ax1 = x1 + sx - a.ox;
  const ay1 = y1 + sy - a.oy;
  const sumB = rectangle(b.sum, strideB, x0, y0, x1, y1);
  const sumB2 = rectangle(b.square, strideB, x0, y0, x1, y1);
  const sumA = rectangle(a.sum, strideA, ax0, ay0, ax1, ay1);
  const sumA2 = rectangle(a.square, strideA, ax0, ay0, ax1, ay1);
  let cross = 0;
  for (let y = y0; y < y1; y += 1) {
    let ia = (ay0 + y - y0) * a.map.width + ax0;
    let ib = y * b.map.width + x0;
    for (let x = x0; x < x1; x += 1) {
      cross += a.map.data[ia] * b.map.data[ib];
      ia += 1;
      ib += 1;
    }
  }
  const varianceA = sumA2 - (sumA * sumA) / count;
  const varianceB = sumB2 - (sumB * sumB) / count;
  if (varianceA <= 1e-9 || varianceB <= 1e-9) return 0;
  return (cross - (sumA * sumB) / count) / Math.sqrt(varianceA * varianceB);
}

interface Candidate {
  scale: number;
  shiftX: number;
  shiftY: number;
  score: number;
}

/** The region of the scaled optical picture where a thermal picture `b` can lie with its centre within `reach` widths of the middle. */
function searchFrame(whole: { width: number; height: number }, b: Summed, reach: number): Frame {
  const radius = Math.ceil(reach * b.map.width);
  const x = Math.round((whole.width - b.map.width) / 2);
  const y = Math.round((whole.height - b.map.height) / 2);
  return { x0: x - radius - 1, y0: y - radius - 1, x1: x + radius + b.map.width + 2, y1: y + radius + b.map.height + 2 };
}

/** Best shift of `b` over `a` whose picture centres are within `reach` widths of `b`; null when none overlaps enough. */
function bestShift(a: Summed, b: Summed, reach: number): { shiftX: number; shiftY: number; score: number } | null {
  const centreX = Math.round((a.width - b.map.width) / 2);
  const centreY = Math.round((a.height - b.map.height) / 2);
  const radius = Math.ceil(reach * b.map.width);
  let best: { shiftX: number; shiftY: number; score: number } | null = null;
  for (let dy = -radius; dy <= radius; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const score = correlation(a, b, centreX + dx, centreY + dy);
      if (score > -2 && (!best || score > best.score)) best = { shiftX: centreX + dx, shiftY: centreY + dy, score };
    }
  }
  return best;
}

function scales(min: number, max: number): number[] {
  const list: number[] = [];
  for (let scale = min; scale <= max * 1.0001; scale *= COARSE_STEP) list.push(scale);
  return list;
}

/** Peak of three samples (left, centre, right) as an offset from the centre, −0.5…0.5. */
function peak(left: number, centre: number, right: number): number {
  const curvature = left - 2 * centre + right;
  if (curvature >= 0) return 0;
  return Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / curvature));
}

/** The shift that keeps the centre of a picture `width` wide where it was when the scale changes from `from` to `to`. */
function pivot(shift: number, width: number, from: number, to: number): number {
  return ((width / 2 + shift) * from) / to - width / 2;
}

/** The part of the scaled picture around a thermal picture `b` laid at (`sx`, `sy`), with room for the search around it. */
function around(b: Summed, sx: number, sy: number, margin: number): Frame {
  return { x0: sx - margin, y0: sy - margin, x1: sx + b.map.width + margin, y1: sy + b.map.height + margin };
}

/** The best correlation of `b` over `a` for shifts within `radius` of (`sx`, `sy`). */
function nearest(a: Summed, b: Summed, sx: number, sy: number, radius: number): { shiftX: number; shiftY: number; score: number } | null {
  let best: { shiftX: number; shiftY: number; score: number } | null = null;
  for (let dy = -radius; dy <= radius; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      const score = correlation(a, b, sx + dx, sy + dy);
      if (score > -2 && (!best || score > best.score)) best = { shiftX: sx + dx, shiftY: sy + dy, score };
    }
  }
  return best;
}

/** Sub-pixel position and scale around an integer maximum, from the correlation at its neighbours. */
function subpixel(a: Summed, b: Summed, at: Candidate): Candidate {
  const step = REFINE_STEP[0];
  const sx = Math.round(at.shiftX);
  const sy = Math.round(at.shiftY);
  const seen = resample(a, at.scale, around(b, sx, sy, 3));
  const centre = correlation(seen, b, sx, sy);
  const x = peak(correlation(seen, b, sx - 1, sy), centre, correlation(seen, b, sx + 1, sy));
  const y = peak(correlation(seen, b, sx, sy - 1), centre, correlation(seen, b, sx, sy + 1));
  // Along the scale the best shift moves too, so each scale gets its own best neighbour.
  const along = (scale: number) => {
    const px = Math.round(pivot(sx, b.map.width, at.scale, scale));
    const py = Math.round(pivot(sy, b.map.height, at.scale, scale));
    return nearest(resample(a, scale, around(b, px, py, 3)), b, px, py, 1)?.score ?? centre;
  };
  const s = peak(along(at.scale / step), centre, along(at.scale * step));
  const scale = at.scale * Math.pow(step, s);
  return { scale, shiftX: pivot(sx + x, b.map.width, at.scale, scale), shiftY: pivot(sy + y, b.map.height, at.scale, scale), score: centre };
}

/**
 * Finds where the thermal picture lies in the optical one. Both are given as edge pyramids (`edgePyramid`) of
 * pictures taken in the same pixel pitch ratio they are measured in. Returns null when nothing correlates.
 */
export function register(optical: EdgePyramid, thermal: EdgePyramid, options: SearchOptions): Match | null {
  const reach = options.reach ?? 0.5;
  const a = optical.levels.map((map) => summed(map));
  const b = thermal.levels.map((map) => summed(map));
  const top = LEVELS - 1;
  const coarseA = summed(optical.coarse);
  const coarseB = summed(thermal.coarse);

  // Scales to try at the coarsest level: all of them, or the neighbourhood of the last result.
  const hint = options.hint ?? null;
  const list = hint ? [0.8, 0.87, 0.93, 1, 1.075, 1.15, 1.25].map((factor) => hint.scale * factor) : scales(options.scaleMin, options.scaleMax);

  const found: Candidate[] = [];
  for (const scale of list) {
    if (scale < options.scaleMin / 1.3 || scale > options.scaleMax * 1.3) continue;
    const seen = resample(coarseA, scale, searchFrame(scaledSize(coarseA, scale), coarseB, reach));
    const shift = bestShift(seen, coarseB, reach);
    if (shift) found.push({ scale, ...shift });
  }
  if (!found.length) return null;
  found.sort((p, q) => q.score - p.score);

  // Refine the best few, each at the finer levels; a wrong coarse winner usually loses here.
  const chosen: Candidate[] = [];
  for (const candidate of found) {
    if (chosen.length >= CANDIDATES) break;
    if (chosen.some((other) => Math.abs(Math.log(other.scale / candidate.scale)) < 2.5 * Math.log(COARSE_STEP))) continue;
    chosen.push(candidate);
  }
  // One level finer: the best of three scales around the current one, each with its best shift nearby. A shift
  // measured one level coarser doubles; the scale does not change with the level. A different scale keeps the
  // centre of the thermal picture where it was, so the shift follows it.
  const finer = (current: Candidate, level: number): Candidate | null => {
    const step = REFINE_STEP[level];
    const radius = level === 0 ? REFINE_RADIUS - 1 : REFINE_RADIUS;
    let next: Candidate | null = null;
    for (const factor of [1 / step, 1, step]) {
      const scale = current.scale * factor;
      const sx0 = Math.round(pivot(current.shiftX * 2, b[level].map.width, current.scale, scale));
      const sy0 = Math.round(pivot(current.shiftY * 2, b[level].map.height, current.scale, scale));
      const seen = resample(a[level], scale, around(b[level], sx0, sy0, radius + 2));
      const near = nearest(seen, b[level], sx0, sy0, radius);
      if (near && (!next || near.score > next.score)) next = { scale, shiftX: near.shiftX, shiftY: near.shiftY, score: near.score };
    }
    return next;
  };
  // Every candidate goes down to the second-finest level; only the best of them is taken to the finest, the costliest.
  let best: Candidate | null = null;
  for (const start of chosen) {
    let current: Candidate | null = start;
    for (let level = top - 1; level >= 1 && current; level -= 1) current = finer(current, level);
    if (current && (!best || current.score > best.score)) best = current;
  }
  const last = best && finer(best, 0);
  if (!last) return null;
  best = subpixel(a[0], b[0], last);

  // The rival: the best coarse score at a scale far from the winner's.
  const winner = best.scale;
  const rivals = found.filter((candidate) => Math.abs(Math.log(candidate.scale / winner)) > 3 * Math.log(COARSE_STEP));
  const rival = rivals.length ? rivals[0].score : -1;
  return { scale: best.scale, shiftX: best.shiftX, shiftY: best.shiftY, score: best.score, rival };
}

/** Where a point of the thermal picture lies in the optical one (both in the pixels of the finest pyramid level). */
export function mapPoint(match: Match, x: number, y: number): { x: number; y: number } {
  return { x: (x + match.shiftX) * match.scale, y: (y + match.shiftY) * match.scale };
}
