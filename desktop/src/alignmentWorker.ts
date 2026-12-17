/// <reference lib="webworker" />
import { edgePyramid, grayFromRgba, register, type Match } from "./registration";

/** One picture of the pair, brought to the working size by the window: RGBA pixels. */
export interface AlignPicture {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface AlignRequest {
  optical: AlignPicture;
  thermal: AlignPicture;
  scaleMin: number;
  scaleMax: number;
  /** Below this a result near the last one is not trusted and the whole scale range is searched again. */
  minScore: number;
  /** The last trusted result: searched first, near its scale. */
  hint: Match | null;
}

export type AlignResponse = { kind: "result"; match: Match | null; ms: number; usedHint: boolean } | { kind: "error"; message: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<AlignRequest>) => {
  try {
    const { optical, thermal, scaleMin, scaleMax, minScore, hint } = event.data;
    const started = performance.now();
    const a = edgePyramid(grayFromRgba(optical.rgba, optical.width, optical.height));
    const b = edgePyramid(grayFromRgba(thermal.rgba, thermal.width, thermal.height));
    let match = hint ? register(a, b, { scaleMin, scaleMax, hint }) : null;
    const usedHint = match !== null && match.score >= minScore;
    if (!usedHint) match = register(a, b, { scaleMin, scaleMax });
    scope.postMessage({ kind: "result", match, ms: performance.now() - started, usedHint } satisfies AlignResponse);
  } catch (error) {
    scope.postMessage({ kind: "error", message: String(error) } satisfies AlignResponse);
  }
};
