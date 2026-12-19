import { memo, useEffect, useRef } from "react";
import type { CSSProperties, MutableRefObject } from "react";
import { reticleCentre, type AxisError } from "./alignment";
import type { Box } from "./frame";
import { overlayBox, overlayRelation, wipeClip } from "./overlay";
import { paletteFilter } from "./thermal";
import type { CameraConfig, ReticleConfig, ThermalOverlayConfig } from "./types";

/**
 * The other camera's picture over this pane: each frame of its canvas is copied (mirroring applied, the thermal one
 * with the palette of its own pane) and placed so its axis lies on this pane's axis, scaled by the fields of view.
 * The scale is the alignment's while it measures one, otherwise the operator's. The thermal picture lies over CAM 01
 * or the CAM 01 picture over the thermal one (`overlay.target`).
 */
export const PictureOverlay = memo(function PictureOverlay({ label, canvases, source, sourceSize, frame, k, baseSize, baseReticles, overlay, alignment, paneWidth, onWipe }: {
  /** Name of the camera whose picture is laid, for the badge. */
  label: string;
  canvases: MutableRefObject<Record<CameraConfig["id"], HTMLCanvasElement | null>>;
  /** The camera whose picture is laid over this pane. */
  source: CameraConfig;
  sourceSize: { width: number; height: number };
  /** This pane's whole frame as placed in the pane, and CSS px per its video px. */
  frame: Box;
  k: number;
  baseSize: { width: number; height: number };
  baseReticles: ReticleConfig[];
  overlay: ThermalOverlayConfig;
  alignment: { scale: number | null; error: AxisError | null };
  paneWidth: number;
  onWipe: (fraction: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const flip = useRef({ x: source.flipX, y: source.flipY });
  flip.current = { x: source.flipX, y: source.flipY };
  const sourceId = source.id;

  // Copy every frame; the copy is cheap (GPU) and stops with the overlay.
  useEffect(() => {
    let frameId = 0;
    const draw = () => {
      frameId = requestAnimationFrame(draw);
      const from = canvases.current[sourceId];
      const target = canvasRef.current;
      if (!from || !target || from.width < 2 || from.height < 2) return;
      if (target.width !== from.width || target.height !== from.height) {
        target.width = from.width;
        target.height = from.height;
      }
      const context = target.getContext("2d");
      if (!context) return;
      const { x, y } = flip.current;
      context.setTransform(x ? -1 : 1, 0, 0, y ? -1 : 1, x ? from.width : 0, y ? from.height : 0);
      context.drawImage(from, 0, 0);
    };
    frameId = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frameId);
  }, [canvases, sourceId]);

  // Reticle offsets are CSS px of each pane: the laid camera's convert with the scale of its own pane.
  const rect = canvases.current[sourceId]?.getBoundingClientRect();
  const kSource = rect && rect.width > 1 && sourceSize.width > 0 ? Math.min(rect.width / sourceSize.width, rect.height / sourceSize.height) : k;
  const scale = alignment.scale ?? overlay.scale;
  const matched = overlay.anchor === "match" && alignment.error !== null;
  const { ratio, offset } = overlayRelation(overlay.target, scale, matched && alignment.error ? alignment.error : { dx: 0, dy: 0 });
  const box = overlayBox({
    frame,
    k,
    baseAxis: reticleCentre({ ...baseSize, scale: k }, baseReticles),
    laid: sourceSize,
    laidAxis: reticleCentre({ ...sourceSize, scale: kSource }, source.reticles),
    ratio,
    offset,
  });
  const lineX = overlay.wipe * paneWidth;
  const style: CSSProperties = {
    left: box.left,
    top: box.top,
    width: box.width,
    height: box.height,
    opacity: overlay.mode === "wipe" ? 1 : overlay.opacity,
    filter: sourceId === "camera2" ? paletteFilter(source.thermal.palette) ?? undefined : undefined,
    mixBlendMode: overlay.mode === "difference" ? "difference" : undefined,
    clipPath: overlay.mode === "wipe" ? wipeClip(box, lineX) : undefined,
  };
  const how = `${alignment.scale !== null ? "масштаб по сведению" : "масштаб ручной"} ×${ratio.toFixed(2)} · ${matched ? "по совпадению" : "по осям"}`;

  return (
    <>
      <canvas ref={canvasRef} className={`picture-overlay ${overlay.mode}`} style={style} aria-hidden="true" />
      {overlay.mode === "wipe" && (
        <div
          className="overlay-wipe"
          style={{ left: lineX }}
          role="slider"
          aria-label="Шторка наложения"
          aria-valuenow={Math.round(overlay.wipe * 100)}
          title="Тяните шторку · двойной щелчок — в середину"
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const pane = event.currentTarget.parentElement?.getBoundingClientRect();
            if (pane && pane.width > 0) onWipe(Math.min(1, Math.max(0, (event.clientX - pane.left) / pane.width)));
          }}
          onDoubleClick={() => onWipe(0.5)}
        >
          <i />
        </div>
      )}
      <span className={`overlay-badge on-${overlay.target}`}>{label} поверх · {how}</span>
    </>
  );
});
