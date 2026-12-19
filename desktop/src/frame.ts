import type { CameraConfig, CropConfig, GuideAxis, GuideConfig, GuideLine } from "./types";

/**
 * Where a picture sits in its pane, and the guide lines drawn over it. Pure geometry, so the checks
 * (scripts/frame-check.mjs) run it without a window.
 */

export interface Size {
  width: number;
  height: number;
}

export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Part of the frame kept on each axis, centred. */
export const CROP_LIMITS = [0.1, 1] as const;
export const NO_CROP: CropConfig = { width: 1, height: 1 };
export const MAX_GUIDES = 12;

/**
 * Only the optical camera is cropped: the thermal pane keeps its whole picture, since its measuring points and
 * the camera's temperature API address the whole frame.
 */
export const cropOf = (camera: CameraConfig): CropConfig => (camera.id === "camera1" ? camera.crop : NO_CROP);
export const isCropped = (crop: CropConfig) => crop.width < 1 || crop.height < 1;

/**
 * The picture in a pane: the kept part of the frame fitted like `object-fit: contain` (`view`), the whole frame it
 * is cut from (`canvas`, larger than the view when cropped, centred on the pane like the view) and the CSS pixels
 * per video pixel. The crop is centred, so the frame centre stays at the pane centre, where the reticles are.
 */
export function frameLayout(pane: Size, frame: Size, crop: CropConfig): { view: Box; canvas: Box; scale: number } | null {
  if (!(pane.width > 0 && pane.height > 0 && frame.width > 0 && frame.height > 0)) return null;
  const keptWidth = frame.width * crop.width;
  const keptHeight = frame.height * crop.height;
  const scale = Math.min(pane.width / keptWidth, pane.height / keptHeight);
  const centred = (width: number, height: number): Box => ({ left: (pane.width - width) / 2, top: (pane.height - height) / 2, width, height });
  return { view: centred(keptWidth * scale, keptHeight * scale), canvas: centred(frame.width * scale, frame.height * scale), scale };
}

/** CSS `clip-path` that hides what the centred crop cuts off; symmetric, so mirroring does not move it. */
export const cropClip = (crop: CropConfig) => `inset(${((1 - crop.height) / 2) * 100}% ${((1 - crop.width) / 2) * 100}%)`;

/** The part of the frame a centred crop keeps, in video pixels. */
export function cropRect(frame: Size, crop: CropConfig): Box {
  const width = frame.width * crop.width;
  const height = frame.height * crop.height;
  return { left: (frame.width - width) / 2, top: (frame.height - height) / 2, width, height };
}

/** The centred crop that gives the frame the proportions of another picture (e.g. the thermal camera's). */
export function cropToAspect(frame: Size, aspect: number): CropConfig {
  if (!(frame.width > 0 && frame.height > 0 && aspect > 0)) return NO_CROP;
  const own = frame.width / frame.height;
  const fit = (value: number) => Math.max(CROP_LIMITS[0], Math.min(1, value));
  return own > aspect ? { width: fit(aspect / own), height: 1 } : { width: 1, height: fit(own / aspect) };
}

/** «1350×1080», the size of the kept part in video pixels. */
export const keptSize = (frame: Size, crop: CropConfig) => `${Math.round(frame.width * crop.width)}×${Math.round(frame.height * crop.height)}`;

/** Proportions as people name them (16:9, 5:4, 4:3), or as a number when none is close. */
export function aspectLabel(width: number, height: number): string {
  if (!(width > 0 && height > 0)) return "—";
  const ratio = width / height;
  for (const [w, h] of [[16, 9], [5, 4], [4, 3], [3, 2], [1, 1], [16, 10], [21, 9], [9, 16], [4, 5], [3, 4]]) {
    if (Math.abs(ratio - w / h) < 0.005) return `${w}:${h}`;
  }
  return ratio.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

/**
 * Where a new line of an axis goes: the middle of the picture when it has none, otherwise the middle of the widest
 * free stretch, so repeated presses fill the picture evenly (½, then ¼ and ¾, …).
 */
export function nextGuidePosition(lines: GuideLine[], axis: GuideAxis): number {
  const taken = lines.filter((line) => line.axis === axis).map((line) => line.at);
  const stops = [0, ...taken, 1].sort((a, b) => a - b);
  let best = { from: 0, length: -1 };
  for (let index = 1; index < stops.length; index += 1) {
    const length = stops[index] - stops[index - 1];
    if (length > best.length + 1e-9) best = { from: stops[index - 1], length };
  }
  return Math.round((best.from + best.length / 2) * 10000) / 10000;
}

/** Adds a line of the axis, or returns null when all MAX_GUIDES are used. */
export function addGuide(lines: GuideLine[], axis: GuideAxis): GuideLine[] | null {
  if (lines.length >= MAX_GUIDES) return null;
  return [...lines, { axis, at: nextGuidePosition(lines, axis) }];
}

/** Lines at a third and two thirds on both axes, added to the existing ones where not already there. */
export function addThirds(lines: GuideLine[]): GuideLine[] {
  const result = [...lines];
  for (const axis of ["h", "v"] as const) {
    for (const at of [1 / 3, 2 / 3]) {
      const near = result.some((line) => line.axis === axis && Math.abs(line.at - at) < 0.002);
      if (!near && result.length < MAX_GUIDES) result.push({ axis, at: Math.round(at * 10000) / 10000 });
    }
  }
  return result;
}

const within = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

/** A stored crop, repaired: missing or damaged values mean no crop on that axis. */
export function normalizeCrop(stored: unknown): CropConfig {
  const crop = isObject(stored) ? stored : {};
  return { width: within(finite(crop.width, 1), CROP_LIMITS[0], 1), height: within(finite(crop.height, 1), CROP_LIMITS[0], 1) };
}

/** Stored guide settings, repaired: unknown values fall back to the defaults, malformed lines are dropped. */
export function normalizeGuides(defaults: GuideConfig, stored: unknown): GuideConfig {
  const guides = isObject(stored) ? stored : {};
  const lines = Array.isArray(guides.lines) ? guides.lines : [];
  return {
    enabled: typeof guides.enabled === "boolean" ? guides.enabled : defaults.enabled,
    panes: guides.panes === "both" || guides.panes === "camera1" || guides.panes === "camera2" ? guides.panes : defaults.panes,
    color: typeof guides.color === "string" && /^#[0-9a-f]{6}$/i.test(guides.color) ? guides.color : defaults.color,
    opacity: within(finite(guides.opacity, defaults.opacity), 0.2, 1),
    lines: lines
      .filter((line): line is { axis: GuideAxis; at: number } => isObject(line) && (line.axis === "h" || line.axis === "v") && typeof line.at === "number" && Number.isFinite(line.at))
      .slice(0, MAX_GUIDES)
      .map((line) => ({ axis: line.axis, at: within(line.at, 0, 1) })),
  };
}

/** Whether the guide lines are drawn on the pane of this camera. */
export const guidesOn = (guides: GuideConfig, id: CameraConfig["id"]) => guides.enabled && guides.lines.length > 0 && (guides.panes === "both" || guides.panes === id);

/** Draws the guide lines over a picture on a 2D canvas as the screen layer shows them (split recording). */
export function drawGuides(context: CanvasRenderingContext2D, guides: GuideConfig, box: Box, k: number) {
  const width = Math.max(1, k);
  context.save();
  context.beginPath();
  context.rect(box.left, box.top, box.width, box.height);
  context.clip();
  context.globalAlpha = guides.opacity;
  for (const [color, extra] of [["rgba(0, 0, 0, 0.55)", 2 * width], [guides.color, 0]] as const) {
    context.strokeStyle = color;
    context.lineWidth = width + extra;
    context.beginPath();
    for (const line of guides.lines) {
      if (line.axis === "h") {
        const y = box.top + line.at * box.height;
        context.moveTo(box.left, y);
        context.lineTo(box.left + box.width, y);
      } else {
        const x = box.left + line.at * box.width;
        context.moveTo(x, box.top);
        context.lineTo(x, box.top + box.height);
      }
    }
    context.stroke();
  }
  context.restore();
}
