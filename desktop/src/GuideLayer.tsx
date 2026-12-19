import { memo, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, RefObject } from "react";
import type { Box, Size } from "./frame";
import type { GuideConfig, GuideLine } from "./types";

/** Size of the pane in CSS pixels, followed while `enabled` (a hidden or unused pane is not observed). */
export function usePaneSize(paneRef: RefObject<HTMLDivElement | null>, enabled: boolean): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    const pane = paneRef.current;
    if (!enabled || !pane) return setSize(null);
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setSize((current) => (current && current.width === width && current.height === height ? current : { width, height }));
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [paneRef, enabled]);
  return size;
}

const percent = (value: number) => `${(value * 100).toFixed(1)} %`;

/**
 * Guide lines over the picture of one pane (`box`, where the picture is shown). The lines are shared by both
 * panes: dragging one here moves it in the other pane too; a double click removes it.
 */
export const GuideLayer = memo(function GuideLayer({ guides, box, onChange }: {
  guides: GuideConfig;
  box: Box;
  onChange: (lines: GuideLine[]) => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<number | null>(null);

  const position = (line: GuideLine, event: { clientX: number; clientY: number }) => {
    const rect = layerRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return null;
    const value = line.axis === "h" ? (event.clientY - rect.top) / rect.height : (event.clientX - rect.left) / rect.width;
    return Math.round(Math.min(1, Math.max(0, value)) * 10000) / 10000;
  };
  const grab = (index: number) => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(index);
  };
  const move = (index: number) => (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragging !== index) return;
    const line = guides.lines[index];
    const at = line ? position(line, event) : null;
    if (at !== null && at !== line.at) onChange(guides.lines.map((item, slot) => (slot === index ? { ...item, at } : item)));
  };

  return (
    <div
      ref={layerRef}
      className="guide-layer"
      style={{ left: box.left, top: box.top, width: box.width, height: box.height, "--guide-color": guides.color, opacity: guides.opacity } as CSSProperties}
    >
      {guides.lines.map((line, index) => (
        <div
          key={index}
          className={`guide ${line.axis} ${dragging === index ? "dragging" : ""}`}
          style={line.axis === "h" ? { top: `${line.at * 100}%` } : { left: `${line.at * 100}%` }}
          onPointerDown={grab(index)}
          onPointerMove={move(index)}
          onPointerUp={() => setDragging(null)}
          onPointerCancel={() => setDragging(null)}
          onDoubleClick={(event) => {
            event.stopPropagation();
            onChange(guides.lines.filter((_, slot) => slot !== index));
          }}
          title={`${line.axis === "h" ? "Горизонтальная" : "Вертикальная"} линия ${percent(line.at)}: перетащите · двойной щелчок убирает`}
        >
          <i />
          <span>{line.axis === "h" ? "Г" : "В"} {percent(line.at)}</span>
        </div>
      ))}
    </div>
  );
});
