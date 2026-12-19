import type { Box } from "./frame";
import type { ThermalOverlayConfig } from "./types";

/**
 * One camera's picture laid over the other's pane, to see whether they coincide: the thermal picture over CAM 01 or
 * the CAM 01 picture over the thermal one. Pure geometry, so `scripts/overlay-check.mjs` can test it under node.
 */
export const OVERLAY_LIMITS = { opacity: [0.05, 1], scale: [0.2, 12], wipe: [0, 1] } as const;

export const OVERLAY_MODES: { value: ThermalOverlayConfig["mode"]; label: string }[] = [
  { value: "blend", label: "Прозрачность" },
  { value: "wipe", label: "Шторка" },
  { value: "difference", label: "Разность" },
];

export const OVERLAY_ANCHORS: { value: ThermalOverlayConfig["anchor"]; label: string }[] = [
  { value: "axes", label: "По осям" },
  { value: "match", label: "По совпадению" },
];

interface Point {
  x: number;
  y: number;
}

const clamp = (value: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, value));
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/** A stored overlay as the app can use it: unknown modes fall back, numbers are brought into range. */
export function normalizeOverlay(defaults: ThermalOverlayConfig, stored: unknown): ThermalOverlayConfig {
  const value = isRecord(stored) ? stored : {};
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : defaults.enabled,
    target: value.target === "camera1" || value.target === "camera2" ? value.target : defaults.target,
    mode: OVERLAY_MODES.some((item) => item.value === value.mode) ? (value.mode as ThermalOverlayConfig["mode"]) : defaults.mode,
    anchor: OVERLAY_ANCHORS.some((item) => item.value === value.anchor) ? (value.anchor as ThermalOverlayConfig["anchor"]) : defaults.anchor,
    opacity: clamp(finite(value.opacity, defaults.opacity), OVERLAY_LIMITS.opacity),
    scale: clamp(finite(value.scale, defaults.scale), OVERLAY_LIMITS.scale),
    wipe: clamp(finite(value.wipe, defaults.wipe), OVERLAY_LIMITS.wipe),
  };
}

/**
 * Where the laid picture goes over the base pane, CSS px. `frame` is the whole base frame as placed in its pane (CSS px
 * per base video px = `k`); points are in video pixels of the pictures as shown (mirroring applied). The laid
 * picture's axis point (its reticle) is put on the base axis point, moved by `offset` base px: zero lays the axes over
 * each other (what differs is how far they are apart), the alignment's error lays the pictures over each other where
 * they match.
 */
export function overlayBox({ frame, k, baseAxis, laid, laidAxis, ratio, offset }: {
  frame: Box;
  k: number;
  baseAxis: Point;
  laid: { width: number; height: number };
  laidAxis: Point;
  /** Base video px per laid video px. */
  ratio: number;
  offset: { dx: number; dy: number };
}): Box {
  return {
    left: frame.left + (baseAxis.x + offset.dx - laidAxis.x * ratio) * k,
    top: frame.top + (baseAxis.y + offset.dy - laidAxis.y * ratio) * k,
    width: laid.width * ratio * k,
    height: laid.height * ratio * k,
  };
}

/**
 * The alignment measures the thermal picture in the optical one: `scale` optical px per thermal px and `error` (where
 * the thermal axis point lies in the optical picture, minus the optical axis point) in optical px. Laid the other way,
 * the CAM 01 picture over the thermal pane, both turn round: the optical picture is 1/scale as large and the point
 * that matches the thermal axis lies `error` optical px off the optical axis, i.e. −error/scale thermal px.
 */
export function overlayRelation(target: ThermalOverlayConfig["target"], scale: number, error: { dx: number; dy: number }) {
  return target === "camera1"
    ? { ratio: scale, offset: { dx: error.dx, dy: error.dy } }
    : { ratio: 1 / scale, offset: { dx: -error.dx / scale, dy: -error.dy / scale } };
}

/** The «шторка» clip: the laid picture shown right of the line at `lineX` (pane CSS px), as an inset of its box. */
export function wipeClip(box: Box, lineX: number): string {
  const cut = box.width > 0 ? clamp((lineX - box.left) / box.width, [0, 1]) : 0;
  return `inset(0 0 0 ${(cut * 100).toFixed(3)}%)`;
}
