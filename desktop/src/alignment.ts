import type { Match } from "./registration";
import type { ReticleConfig } from "./types";

/** A picture as the operator sees it: video size, and CSS pixels shown per video pixel (object-fit: contain). */
export interface FrameView {
  width: number;
  height: number;
  scale: number;
}

export interface AxisError {
  dx: number;
  dy: number;
}

export type AlignmentState = "off" | "noPicture" | "searching" | "noMatch" | "measuring" | "aligned";

/** What the alignment measures right now. */
export interface AlignmentView {
  state: AlignmentState;
  /** Where the thermal axis point lies relative to the optical reticle, in CAM 01 video pixels (+x right, +y down). */
  error: AxisError | null;
  /** Correlation of the two edge maps, 0…1, and the scale found (optical pixels per thermal pixel). */
  score: number | null;
  scale: number | null;
  /** How long the last match took, ms. */
  ms: number | null;
}

export const ALIGNMENT_OFF: AlignmentView = { state: "off", error: null, score: null, scale: null, ms: null };

/** Centre of the first enabled reticle, in video pixels (reticle offsets are CSS pixels). */
export function reticleCentre(view: FrameView, reticles: ReticleConfig[]): { x: number; y: number } {
  const reticle = reticles.find((item) => item.enabled) ?? reticles[0];
  const offsetX = reticle ? reticle.offsetX : 0;
  const offsetY = reticle ? reticle.offsetY : 0;
  return { x: view.width / 2 + offsetX / view.scale, y: view.height / 2 + offsetY / view.scale };
}

export const within = (error: AxisError | null, tolerance: number) => error !== null && Math.abs(error.dx) <= tolerance && Math.abs(error.dy) <= tolerance;

export const signed = (value: number) => `${value >= 0 ? "+" : "−"}${Math.abs(value).toFixed(1)}`;

/** Component-wise median: one wrong measurement among several does not move the result. */
export function medianError(errors: AxisError[]): AxisError | null {
  if (!errors.length) return null;
  const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  return { dx: middle(errors.map((error) => error.dx)), dy: middle(errors.map((error) => error.dy)) };
}

/** One picture as the alignment saw it: how it was shrunk for the search and how it is shown. */
export interface Framing extends FrameView {
  /** Video pixels per pixel of the shrunk picture the search worked on. */
  factorX: number;
  factorY: number;
}

/**
 * Where the point of the thermal picture that its reticle marks lies in the optical picture, relative to the
 * optical reticle, in optical video pixels (+x right, +y down): the error the two axes have. `match` is in the
 * pixels of the shrunk pictures.
 */
export function landedError(match: Match, optical: Framing, opticalReticles: ReticleConfig[], thermal: Framing, thermalReticles: ReticleConfig[]): AxisError {
  const axisThermal = reticleCentre(thermal, thermalReticles);
  const axisOptical = reticleCentre(optical, opticalReticles);
  const x = (axisThermal.x / thermal.factorX + match.shiftX) * match.scale;
  const y = (axisThermal.y / thermal.factorY + match.shiftY) * match.scale;
  return { dx: x * optical.factorX - axisOptical.x, dy: y * optical.factorY - axisOptical.y };
}

/** Results kept for the median. */
const HISTORY = 5;
/** Once aligned, the axes stay aligned until they leave the tolerance by this factor. */
const RELEASE = 1.3;

/** How far apart the values are once the most extreme one at each end is set aside (all of them while there are fewer than five). */
function spread(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const kept = sorted.length >= HISTORY ? sorted.slice(1, -1) : sorted;
  return kept[kept.length - 1] - kept[0];
}

/**
 * Decides «aligned»: the error (median of the last few measurements) must stay within the tolerance for the hold
 * time, and the measurements must be steady, not an error passing through the tolerance on its way: their spread
 * (without the most extreme ones, so one wild measurement does not count) must be within the tolerance too. A
 * little wider tolerance keeps it once reached, so that noise at its edge does not make it blink.
 */
export class AlignmentTracker {
  private readonly history: AxisError[] = [];
  private since: number | null = null;
  private aligned = false;

  reset(): void {
    this.history.length = 0;
    this.since = null;
    this.aligned = false;
  }

  /**
   * A new measurement at time `now` (ms). `error` is what to show: the median of the last three, so that it follows
   * a moving camera; `becameAligned` is true once, on the measurement that completes the hold.
   */
  update(error: AxisError, now: number, tolerancePx: number, stableMs: number): { error: AxisError; aligned: boolean; becameAligned: boolean } {
    this.history.push(error);
    if (this.history.length > HISTORY) this.history.shift();
    const shown = medianError(this.history.slice(-3))!;
    const filtered = medianError(this.history)!;
    const tolerance = tolerancePx * (this.aligned ? RELEASE : 1);
    const steady = this.history.length >= 3 && spread(this.history.map((item) => item.dx)) <= tolerance && spread(this.history.map((item) => item.dy)) <= tolerance;
    if (steady && within(filtered, tolerance)) this.since ??= now;
    else this.since = null;
    const aligned = this.since !== null && now - this.since >= stableMs;
    const becameAligned = aligned && !this.aligned;
    this.aligned = aligned;
    return { error: shown, aligned, becameAligned };
  }
}

/** A short two-tone beep; silent where the browser refuses audio. */
export function beep(): void {
  try {
    const context = new AudioContext();
    const gain = context.createGain();
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.25, context.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.4);
    gain.connect(context.destination);
    for (const [at, frequency] of [[0, 880], [0.16, 1320]] as const) {
      const oscillator = context.createOscillator();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      oscillator.connect(gain);
      oscillator.start(context.currentTime + at);
      oscillator.stop(context.currentTime + at + 0.16);
    }
    window.setTimeout(() => void context.close(), 800);
  } catch {
    // No audio: the white «СВЕДЕНО» is still there.
  }
}
