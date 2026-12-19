/**
 * Radial menu geometry (mouse gestures as in 3D editors): eight places clockwise from the top. Pure,
 * so `scripts/radial-check.mjs` can test it under node.
 */
export const RADIAL_SLOTS = 8;

/** Commands of the ring, clockwise from the top (CAM 02 has the palette where CAM 01 has the crop). */

/** Radius around the centre where no place is chosen, px. */
export const DEAD_ZONE = 16;
/** How far the right button has to travel before the press counts as a gesture, px. */
export const GESTURE_START = 10;
/** Distance of the buttons from the centre, px. */
export const RING_RADIUS = 78;

export interface Point {
  x: number;
  y: number;
}

/** The place a direction points at (0 = up, clockwise), or null inside the dead zone. */
export function radialSlot(dx: number, dy: number, slots = RADIAL_SLOTS, deadZone = DEAD_ZONE): number | null {
  if (!(Math.hypot(dx, dy) >= deadZone)) return null;
  // Screen y grows downwards: atan2(dx, −dy) is 0 straight up and grows clockwise.
  const step = (2 * Math.PI) / slots;
  const index = Math.round(Math.atan2(dx, -dy) / step);
  return ((index % slots) + slots) % slots;
}

/** Where a place's button sits relative to the centre. */
export function slotOffset(slot: number, radius = RING_RADIUS, slots = RADIAL_SLOTS): Point {
  const angle = (slot * 2 * Math.PI) / slots;
  return { x: Math.round(Math.sin(angle) * radius), y: Math.round(-Math.cos(angle) * radius) };
}

/**
 * The dial: a knob in the middle, a ring of segments around it. Rings with more items are wider, so each segment
 * keeps room for its icon and value: up to twelve.
 */
export const MAX_RING_ITEMS = 12;
export const HUB_RADIUS = 28;
export const RING_INNER = 46;
export function ringOuter(count: number): number {
  return count <= 8 ? 110 : count <= 10 ? 118 : 126;
}
/** Where the contents of a segment sit: halfway across it. */
export const ringMiddle = (count: number) => (RING_INNER + ringOuter(count)) / 2;

/** Margins the widest dial and its caption need inside the pane. */
export const RADIAL_MARGIN = { x: 130, top: 130, bottom: 166 };

const polar = (radius: number, angle: number, origin: number) =>
  `${(origin + Math.sin(angle) * radius).toFixed(2)} ${(origin - Math.cos(angle) * radius).toFixed(2)}`;

/**
 * One segment of the dial as an SVG path, clockwise from the top like the slots, around (origin, origin). The
 * `gap` between neighbours is the same width (px) from the inner edge to the outer one.
 */
export function wedgePath(slot: number, slots: number, inner: number, outer: number, gap = 3, origin = 0): string {
  const span = (2 * Math.PI) / slots;
  const middle = slot * span;
  const padOuter = gap / 2 / outer;
  const padInner = gap / 2 / inner;
  const large = span - 2 * padOuter > Math.PI ? 1 : 0;
  const a = middle - span / 2;
  const b = middle + span / 2;
  return [
    `M ${polar(outer, a + padOuter, origin)}`,
    `A ${outer} ${outer} 0 ${large} 1 ${polar(outer, b - padOuter, origin)}`,
    `L ${polar(inner, b - padInner, origin)}`,
    `A ${inner} ${inner} 0 ${large} 0 ${polar(inner, a + padInner, origin)}`,
    "Z",
  ].join(" ");
}

/** An arc around (0, 0) from one angle to another (radians, clockwise from the top). */
export function arcPath(radius: number, from: number, to: number): string {
  const large = to - from > Math.PI ? 1 : 0;
  return `M ${polar(radius, from, 0)} A ${radius} ${radius} 0 ${large} 1 ${polar(radius, to, 0)}`;
}

/** The knob: a 270° arc open at the bottom, from −135° (minimum) clockwise to +135° (maximum). */
export const KNOB_SWEEP = 270;
/** Lit ticks of the knob, like an LED ring: how many, and how far out. */
export const KNOB_TICKS = 36;
export const KNOB_INNER = 56;
export const KNOB_OUTER = 74;

export interface KnobScale {
  min: number;
  max: number;
  step: number;
  /** log: equal turns multiply the value (sizes from 4 to 2000 px, lens steps from 0.01 to 25 %). */
  curve?: "linear" | "log";
}

const logOk = (knob: KnobScale) => knob.curve === "log" && knob.min > 0;

/** Position of a value along the arc, 0…1. */
export function knobFraction(value: number, knob: KnobScale): number {
  const { min, max } = knob;
  if (!(max > min)) return 0;
  const t = logOk(knob) ? Math.log(value / min) / Math.log(max / min) : (value - min) / (max - min);
  return Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
}

/** Digits after the point that a step has (0.01 → 2, 0.5 → 1, 5 → 0). */
export function stepDigits(step: number): number {
  const text = String(step);
  const point = text.indexOf(".");
  return point < 0 ? 0 : text.length - point - 1;
}

/** A value rounded to its step and kept within the range. */
export function snapValue(value: number, knob: KnobScale): number {
  const { min, max, step } = knob;
  const snapped = Math.round(value / step) * step;
  return Number(Math.min(max, Math.max(min, snapped)).toFixed(stepDigits(step)));
}

/** The value at a position along the arc. */
export function knobValue(fraction: number, knob: KnobScale): number {
  const t = Math.min(1, Math.max(0, fraction));
  const { min, max } = knob;
  const raw = logOk(knob) ? min * Math.pow(max / min, t) : min + (max - min) * t;
  return snapValue(raw, knob);
}

/** Where on the arc a pointer is (centre-relative px): 0…1, the gap at the bottom goes to the nearer end. */
export function knobPointer(dx: number, dy: number): number {
  // 0° straight up, clockwise positive, −180…180.
  const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
  const half = KNOB_SWEEP / 2;
  if (angle > half) return 1;
  if (angle < -half) return 0;
  return (angle + half) / KNOB_SWEEP;
}

/** One wheel notch: a step (×10 with Shift); on a log scale a fiftieth of the arc (×5), so it feels the same everywhere. */
export function knobNudge(value: number, direction: 1 | -1, knob: KnobScale, coarse = false): number {
  if (logOk(knob)) {
    const next = knobValue(knobFraction(value, knob) + direction * (coarse ? 0.1 : 0.02), knob);
    // On a fine scale rounding can swallow a small turn: then at least one step.
    return next === value ? snapValue(value + direction * knob.step, knob) : next;
  }
  return snapValue(value + direction * knob.step * (coarse ? 10 : 1), knob);
}

/** The next option of a choice in the wheel's direction, round the list. */
export function cycleOption<T>(options: readonly T[], current: T, direction: 1 | -1): T {
  if (!options.length) return current;
  const index = options.indexOf(current);
  return options[((index < 0 ? 0 : index + direction) + options.length) % options.length];
}

/** The centre moved inside the pane so the ring and its caption are not cut off; a tiny pane keeps its middle. */
export function clampCentre(point: Point, pane: { width: number; height: number }, margin = RADIAL_MARGIN): Point {
  const axis = (value: number, low: number, high: number, size: number) => (high < low ? size / 2 : Math.min(high, Math.max(low, value)));
  return {
    x: axis(point.x, margin.x, pane.width - margin.x, pane.width),
    y: axis(point.y, margin.top, pane.height - margin.bottom, pane.height),
  };
}
