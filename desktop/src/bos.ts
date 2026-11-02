import type { BosConfig, BosReference, BosView } from "./types";

/**
 * Background-oriented schlieren (BOS). Air of another temperature or composition bends the rays a
 * little, so the textured background seen through it is shifted by a fraction of a pixel. Each frame
 * is compared with a reference picture of the background: the shift is solved per pixel by one
 * Lucas–Kanade step over a square window (the shifts are far below a pixel, so one step is the whole
 * solution) and shown through the palette. Pure math: it runs in a worker (`bosWorker.ts`).
 */

export const BOS_LIMITS = {
  gain: [1, 100],
  window: [1, 12],
  average: [1, 10],
  opacity: [0.1, 1],
} as const;

export const BOS_VIEWS: { id: BosView; label: string }[] = [
  { id: "magnitude", label: "Величина смещения" },
  { id: "horizontal", label: "Смещение по горизонтали" },
  { id: "vertical", label: "Смещение по вертикали" },
  { id: "difference", label: "Разность с фоном" },
];

export const BOS_REFERENCES: { id: BosReference; label: string }[] = [
  { id: "fixed", label: "Снятый кадр" },
  { id: "running", label: "Скользящий, ≈ 2 с" },
];

/** Frames averaged into a captured reference (≈ 1 s): the sensor and compression noise averages out. */
export const REFERENCE_FRAMES = 25;
/** Running reference: weight of each new frame (time constant 50 frames, ≈ 2 s at 25 fps). */
const RUNNING_WEIGHT = 1 / 50;
/** Running reference: its gradients are rebuilt every this many frames. */
const RUNNING_REFRESH = 10;
/** Regularisation, a share of the mean texture energy: no shift is invented where the background is flat. */
const TEXTURE_FLOOR = 0.1;
/**
 * Regularisation by the noise: a shift is believed where the texture beats the picture noise of the
 * compressed thermal stream (≈ 1.5 brightness levels) for shifts of ≈ 0.05 px. Without it the smooth
 * walls of a real thermal scene turned the noise into full-scale shifts.
 */
const NOISE_LEVEL = 1.5;
const TYPICAL_SHIFT = 0.05;
/** Brightness levels at full scale of the `difference` view for gain 1. */
const DIFFERENCE_SCALE = 32;

export function defaultBos(): BosConfig {
  return { enabled: false, view: "magnitude", reference: "fixed", gain: 10, window: 4, average: 3, opacity: 1 };
}

const decimals = (value: number) => (value >= 1 ? value.toFixed(1) : value >= 0.1 ? value.toFixed(2) : value.toFixed(3));

/** Labels of the palette ends: shift in px of the picture (plus: right / down), brightness levels for the difference. */
export function bosScale(bos: BosConfig): { top: string; bottom: string } {
  if (bos.view === "difference") {
    const full = decimals(DIFFERENCE_SCALE / bos.gain);
    return { top: `+${full} ур.`, bottom: `−${full} ур.` };
  }
  const full = decimals(1 / bos.gain);
  return bos.view === "magnitude" ? { top: `${full} px`, bottom: "0 px" } : { top: `+${full} px`, bottom: `−${full} px` };
}

export interface BosSettings {
  view: BosView;
  reference: BosReference;
  gain: number;
  window: number;
  average: number;
  /** Palette, 256 × [r, g, b]: cold end first. */
  lut: Uint8Array;
  /** Mirroring shown on screen: the shift components are reported as seen. */
  flipX: boolean;
  flipY: boolean;
}

export type BosRequest =
  | { kind: "frame"; frame: VideoFrame; settings: BosSettings }
  /** Forget the reference: the next frames capture a new one. */
  | { kind: "reset" }
  /** A picture the page has drawn, handed back for reuse. */
  | { kind: "recycle"; picture: Uint8ClampedArray<ArrayBuffer> };

/** What the pane tells the operator: a reference is being captured, it is ready, or BOS failed. */
export type BosEvent = { kind: "capturing" } | { kind: "ready" } | { kind: "error"; message: string };

export type BosResponse =
  | { kind: "picture"; width: number; height: number; picture: Uint8ClampedArray<ArrayBuffer> | null; capturing: number | null }
  | { kind: "error"; message: string };

/**
 * Normalised box mean over (2·radius + 1)² pixels, clipped at the edges: running sums along the rows,
 * then along the columns with one accumulator row (cache friendly).
 */
export function boxMean(source: Float32Array, target: Float32Array, tmp: Float32Array, acc: Float64Array, width: number, height: number, radius: number) {
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let x = 0; x <= Math.min(radius, width - 1); x += 1) sum += source[row + x];
    for (let x = 0; x < width; x += 1) {
      tmp[row + x] = sum / (Math.min(x + radius, width - 1) - Math.max(x - radius, 0) + 1);
      if (x + radius + 1 < width) sum += source[row + x + radius + 1];
      if (x - radius >= 0) sum -= source[row + x - radius];
    }
  }
  acc.fill(0);
  for (let y = 0; y <= Math.min(radius, height - 1); y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) acc[x] += tmp[row + x];
  }
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const count = Math.min(y + radius, height - 1) - Math.max(y - radius, 0) + 1;
    for (let x = 0; x < width; x += 1) target[row + x] = acc[x] / count;
    if (y + radius + 1 < height) {
      const added = (y + radius + 1) * width;
      for (let x = 0; x < width; x += 1) acc[x] += tmp[added + x];
    }
    if (y - radius >= 0) {
      const removed = (y - radius) * width;
      for (let x = 0; x < width; x += 1) acc[x] -= tmp[removed + x];
    }
  }
}

export class BosEngine {
  private width = 0;
  private height = 0;
  private frame = new Float32Array(0);
  private current: Float32Array | null = null;
  private reference: Float32Array | null = null;
  private referenceSum: Float32Array | null = null;
  private referenceFrames = 0;
  private gradX = new Float32Array(0);
  private gradY = new Float32Array(0);
  private sxx = new Float32Array(0);
  private sxy = new Float32Array(0);
  private syy = new Float32Array(0);
  /** Window the structure tensor was built for; -1 when it has to be rebuilt. */
  private tensorWindow = -1;
  private sinceTensor = 0;
  private floor = 0;
  private change = new Float32Array(0);
  private bx = new Float32Array(0);
  private by = new Float32Array(0);
  private product = new Float32Array(0);
  private tmp = new Float32Array(0);
  private acc = new Float64Array(0);
  private spare: Uint8ClampedArray<ArrayBuffer>[] = [];

  reset() {
    this.reference = null;
    this.referenceSum = null;
    this.referenceFrames = 0;
    this.current = null;
    this.tensorWindow = -1;
  }

  recycle(picture: Uint8ClampedArray<ArrayBuffer>) {
    if (picture.length === this.width * this.height * 4 && this.spare.length < 2) this.spare.push(picture);
  }

  private resize(width: number, height: number) {
    const count = width * height;
    this.width = width;
    this.height = height;
    for (const key of ["frame", "gradX", "gradY", "sxx", "sxy", "syy", "change", "bx", "by", "product", "tmp"] as const) this[key] = new Float32Array(count);
    this.acc = new Float64Array(width);
    this.spare = [];
    this.reset();
  }

  /**
   * Takes one RGBA frame of the white-hot picture. Returns the schlieren picture (RGBA, same size), or
   * null with the number of frames collected while the reference is being captured.
   */
  process(rgba: Uint8ClampedArray, width: number, height: number, settings: BosSettings): { picture: Uint8ClampedArray<ArrayBuffer> | null; capturing: number | null } {
    if (width !== this.width || height !== this.height) this.resize(width, height);
    const count = width * height;
    const frame = this.frame;
    for (let i = 0, j = 0; i < count; i += 1, j += 4) frame[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];

    if (!this.reference) {
      const sum = (this.referenceSum ??= new Float32Array(count));
      for (let i = 0; i < count; i += 1) sum[i] += frame[i];
      this.referenceFrames += 1;
      if (this.referenceFrames < REFERENCE_FRAMES) return { picture: null, capturing: this.referenceFrames };
      for (let i = 0; i < count; i += 1) sum[i] /= this.referenceFrames;
      this.reference = sum;
      this.referenceSum = null;
      this.current = null;
      this.tensorWindow = -1;
    }
    const reference = this.reference;
    if (settings.reference === "running") {
      for (let i = 0; i < count; i += 1) reference[i] += RUNNING_WEIGHT * (frame[i] - reference[i]);
      this.sinceTensor += 1;
      if (this.sinceTensor >= RUNNING_REFRESH) this.tensorWindow = -1;
    }
    let current = this.current;
    if (!current) {
      current = this.current = Float32Array.from(frame);
    } else {
      const weight = 1 / settings.average;
      for (let i = 0; i < count; i += 1) current[i] += weight * (frame[i] - current[i]);
    }

    // The camera's automatic gain rescales the whole picture when something hot enters: fit
    // current ≈ gain · reference + offset on a sample of pixels and compare after undoing it.
    let n = 0, sr = 0, sc = 0, srr = 0, src = 0;
    for (let i = 0; i < count; i += 7) {
      const r = reference[i];
      const c = current[i];
      sr += r;
      sc += c;
      srr += r * r;
      src += r * c;
      n += 1;
    }
    const variance = srr - (sr * sr) / n;
    let gain = variance > n ? (src - (sr * sc) / n) / variance : 1;
    if (!(gain > 0.25 && gain < 4)) gain = 1;
    const offset = (sc - gain * sr) / n;
    const change = this.change;
    for (let i = 0; i < count; i += 1) change[i] = (current[i] - offset) / gain - reference[i];

    const { lut } = settings;
    const picture = this.spare.pop() ?? new Uint8ClampedArray(count * 4);
    const paint = (index: number, t: number) => {
      const level = Math.round((t < 0 ? 0 : t > 1 ? 1 : t) * 255) * 3;
      const j = index * 4;
      picture[j] = lut[level];
      picture[j + 1] = lut[level + 1];
      picture[j + 2] = lut[level + 2];
      picture[j + 3] = 255;
    };
    const radius = settings.window;
    if (settings.view === "difference") {
      boxMean(change, this.bx, this.tmp, this.acc, width, height, radius);
      const scale = settings.gain / DIFFERENCE_SCALE;
      for (let i = 0; i < count; i += 1) paint(i, 0.5 + 0.5 * this.bx[i] * scale);
      return { picture, capturing: null };
    }

    if (this.tensorWindow !== radius) this.buildTensor(radius);
    const { gradX, gradY, sxx, sxy, syy, bx, by, product, floor } = this;
    for (let i = 0; i < count; i += 1) product[i] = gradX[i] * change[i];
    boxMean(product, bx, this.tmp, this.acc, width, height, radius);
    for (let i = 0; i < count; i += 1) product[i] = gradY[i] * change[i];
    boxMean(product, by, this.tmp, this.acc, width, height, radius);
    // change ≈ −∇reference · shift, so (Σ ∇∇ᵀ + floor) · shift = −Σ ∇ · change over the window.
    const scale = settings.gain;
    const signX = settings.flipX ? -1 : 1;
    const signY = settings.flipY ? -1 : 1;
    for (let i = 0; i < count; i += 1) {
      const a = sxx[i] + floor;
      const b = sxy[i];
      const d = syy[i] + floor;
      const det = a * d - b * b;
      const u = (-(d * bx[i] - b * by[i]) / det) * signX;
      const v = (-(a * by[i] - b * bx[i]) / det) * signY;
      if (settings.view === "magnitude") paint(i, Math.sqrt(u * u + v * v) * scale);
      else paint(i, 0.5 + 0.5 * (settings.view === "horizontal" ? u : v) * scale);
    }
    return { picture, capturing: null };
  }

  /** Gradients of the reference (Sobel) and their products averaged over the window. */
  private buildTensor(radius: number) {
    const { width, height, gradX, gradY, product, tmp, acc } = this;
    const reference = this.reference;
    if (!reference) return;
    gradX.fill(0);
    gradY.fill(0);
    for (let y = 1; y < height - 1; y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const i = y * width + x;
        const tl = reference[i - width - 1], t = reference[i - width], tr = reference[i - width + 1];
        const l = reference[i - 1], r = reference[i + 1];
        const bl = reference[i + width - 1], b = reference[i + width], br = reference[i + width + 1];
        gradX[i] = (tr + 2 * r + br - tl - 2 * l - bl) / 8;
        gradY[i] = (bl + 2 * b + br - tl - 2 * t - tr) / 8;
      }
    }
    const count = width * height;
    for (let i = 0; i < count; i += 1) product[i] = gradX[i] * gradX[i];
    boxMean(product, this.sxx, tmp, acc, width, height, radius);
    for (let i = 0; i < count; i += 1) product[i] = gradX[i] * gradY[i];
    boxMean(product, this.sxy, tmp, acc, width, height, radius);
    for (let i = 0; i < count; i += 1) product[i] = gradY[i] * gradY[i];
    boxMean(product, this.syy, tmp, acc, width, height, radius);
    let energy = 0;
    for (let i = 0; i < count; i += 1) energy += this.sxx[i] + this.syy[i];
    // The window means average the noise over (2r + 1)² pixels: the noise floor falls with the window.
    const noiseFloor = (NOISE_LEVEL * NOISE_LEVEL) / ((2 * radius + 1) ** 2 * TYPICAL_SHIFT * TYPICAL_SHIFT);
    this.floor = Math.max((TEXTURE_FLOOR * energy) / (2 * count), noiseFloor);
    this.tensorWindow = radius;
    this.sinceTensor = 0;
  }
}
