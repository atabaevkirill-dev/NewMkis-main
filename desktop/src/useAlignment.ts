import { useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { ALIGNMENT_OFF, AlignmentTracker, beep, landedError, type AlignmentView, type Framing } from "./alignment";
import type { AlignRequest, AlignResponse } from "./alignmentWorker";
import { diagLog } from "./api";
import type { Match } from "./registration";
import type { AppConfig, CameraConfig } from "./types";

/** A new measurement is started this often (one at a time: a late one is not queued). */
const INTERVAL_MS = 450;
/** The pictures are halved in the window before they are sent to the worker. */
const SHRINK = 2;
const MIN_FRAME = 64;
/** The diagnostic line about the measurement is written this often. */
const LOG_MS = 5000;

interface Grab {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  framing: Framing;
}

/** The picture as the operator sees it (mirroring applied) at half size, or null when it cannot be read. */
function grab(canvas: HTMLCanvasElement | null, work: HTMLCanvasElement, camera: CameraConfig): Grab | null {
  if (!canvas || canvas.width < MIN_FRAME || canvas.height < MIN_FRAME) return null;
  const rect = canvas.getBoundingClientRect();
  // A pane that is not shown has no size: its reticle cannot be placed.
  if (rect.width < 2 || rect.height < 2) return null;
  const width = Math.floor(canvas.width / SHRINK);
  const height = Math.floor(canvas.height / SHRINK);
  const context = work.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  work.width = width;
  work.height = height;
  context.save();
  context.translate(camera.flipX ? width : 0, camera.flipY ? height : 0);
  context.scale(camera.flipX ? -1 : 1, camera.flipY ? -1 : 1);
  context.imageSmoothingQuality = "high";
  context.drawImage(canvas, 0, 0, width, height);
  context.restore();
  const rgba = context.getImageData(0, 0, width, height).data;
  return {
    rgba,
    width,
    height,
    framing: {
      width: canvas.width,
      height: canvas.height,
      scale: Math.min(rect.width / canvas.width, rect.height / canvas.height),
      factorX: canvas.width / width,
      factorY: canvas.height / height,
    },
  };
}

/**
 * Aligns the optical axis of CAM 01 with the thermal axis of CAM 02 by the pictures: the frames of both cameras
 * are laid over each other (src/registration.ts, in a worker) and the point of the CAM 02 picture where its
 * reticle is lands somewhere in the CAM 01 picture; the distance of that point from the CAM 01 reticle is
 * the error. «Aligned» is that error staying within the tolerance for the hold time, with the pictures really
 * matching (correlation above the minimum).
 */
export function useAlignment({ config, canvases, live, onAligned }: {
  config: AppConfig;
  canvases: MutableRefObject<Record<CameraConfig["id"], HTMLCanvasElement | null>>;
  live: Record<CameraConfig["id"], boolean>;
  onAligned?: () => void;
}): AlignmentView {
  const [view, setView] = useState<AlignmentView>(ALIGNMENT_OFF);
  const { enabled } = config.alignment;
  // Read by the timer on every round, so a settings change never restarts the worker.
  const latest = useRef({ config, live });
  latest.current = { config, live };
  const onAlignedRef = useRef(onAligned);
  onAlignedRef.current = onAligned;

  useEffect(() => {
    if (!enabled) {
      setView(ALIGNMENT_OFF);
      return;
    }
    setView({ ...ALIGNMENT_OFF, state: "searching" });
    let worker: Worker;
    try {
      worker = new Worker(new URL("./alignmentWorker.ts", import.meta.url), { type: "module" });
    } catch (error) {
      diagLog(`[align] обработчик не запущен: ${String(error)}`);
      setView({ ...ALIGNMENT_OFF, state: "noPicture" });
      return;
    }
    const workOptical = document.createElement("canvas");
    const workThermal = document.createElement("canvas");
    let busy = false;
    let hint: Match | null = null;
    let pending: { optical: Grab; thermal: Grab } | null = null;
    const tracker = new AlignmentTracker();
    let loggedAt = 0;

    const reset = () => {
      tracker.reset();
      hint = null;
    };

    worker.onmessage = (event: MessageEvent<AlignResponse>) => {
      busy = false;
      const answer = event.data;
      const grabbed = pending;
      pending = null;
      if (answer.kind === "error") {
        diagLog(`[align] ошибка расчёта: ${answer.message}`);
        reset();
        setView({ ...ALIGNMENT_OFF, state: "noMatch" });
        return;
      }
      const { alignment, cameras } = latest.current.config;
      const match = answer.match;
      const now = performance.now();
      if (!grabbed || !match || match.score < alignment.minScore) {
        reset();
        if (now - loggedAt > LOG_MS) {
          loggedAt = now;
          diagLog(`[align] нет совпадения: ${match ? `лучшее ${match.score.toFixed(2)} при масштабе ${match.scale.toFixed(2)}` : "ничего"}, ${Math.round(answer.ms)} мс`);
        }
        setView({ state: "noMatch", error: null, score: match?.score ?? null, scale: match?.scale ?? null, ms: answer.ms });
        return;
      }
      hint = match;
      const landed = landedError(match, grabbed.optical.framing, cameras[0].reticles, grabbed.thermal.framing, cameras[1].reticles);
      const { error, aligned, becameAligned } = tracker.update(landed, now, alignment.tolerancePx, alignment.stableMs);
      if (becameAligned) onAlignedRef.current?.();
      if (now - loggedAt > LOG_MS) {
        loggedAt = now;
        diagLog(`[align] ${aligned ? "сведено" : "измерение"}: ошибка ${error.dx.toFixed(1)} / ${error.dy.toFixed(1)} px, совпадение ${match.score.toFixed(2)}, масштаб ${match.scale.toFixed(2)}${answer.usedHint ? "" : " (полный поиск)"}, ${Math.round(answer.ms)} мс`);
      }
      setView({ state: aligned ? "aligned" : "measuring", error, score: match.score, scale: match.scale, ms: answer.ms });
    };
    worker.onerror = (event) => {
      busy = false;
      diagLog(`[align] сбой обработчика: ${event.message}`);
      reset();
      setView({ ...ALIGNMENT_OFF, state: "noMatch" });
    };

    const tick = () => {
      const { config: current, live: liveNow } = latest.current;
      if (busy) return;
      if (!liveNow.camera1 || !liveNow.camera2) {
        reset();
        setView((previous) => (previous.state === "noPicture" ? previous : { ...ALIGNMENT_OFF, state: "noPicture" }));
        return;
      }
      const optical = grab(canvases.current.camera1, workOptical, current.cameras[0]);
      const thermal = grab(canvases.current.camera2, workThermal, current.cameras[1]);
      if (!optical || !thermal) {
        reset();
        setView((previous) => (previous.state === "noPicture" ? previous : { ...ALIGNMENT_OFF, state: "noPicture" }));
        return;
      }
      busy = true;
      pending = { optical, thermal };
      const { minScore, scaleMin, scaleMax } = current.alignment;
      const request: AlignRequest = {
        optical: { rgba: optical.rgba, width: optical.width, height: optical.height },
        thermal: { rgba: thermal.rgba, width: thermal.width, height: thermal.height },
        scaleMin,
        scaleMax,
        minScore,
        hint,
      };
      worker.postMessage(request, [optical.rgba.buffer, thermal.rgba.buffer]);
    };

    const timer = window.setInterval(tick, INTERVAL_MS);
    tick();
    return () => {
      window.clearInterval(timer);
      worker.terminate();
    };
  }, [enabled, canvases]);

  return view;
}
