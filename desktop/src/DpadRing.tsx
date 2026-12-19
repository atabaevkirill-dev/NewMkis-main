import { useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Square } from "lucide-react";
import type { JogDirection } from "./api";
import { arcPath, slotOffset, wedgePath } from "./radial";
import type { JogControl } from "./useJog";

/** Directions clockwise from the top, like the places of the right-button dial. */
export const DPAD_DIRECTIONS: JogDirection[] = ["up", "upRight", "right", "downRight", "down", "downLeft", "left", "upLeft"];
const NAMES: Record<JogDirection, string> = {
  up: "вверх",
  upRight: "вверх-вправо",
  right: "вправо",
  downRight: "вниз-вправо",
  down: "вниз",
  downLeft: "вниз-влево",
  left: "влево",
  upLeft: "вверх-влево",
};
const SIZES = { pane: { outer: 50, inner: 21 }, panel: { outer: 42, inner: 18 } } as const;
const DEG = Math.PI / 180;

/**
 * The D-pad as a dial, in the style of the right-button ring: eight segments, each moves the platform while it is
 * held (the diagonals drive both axes); the knob in the middle stops everything. The knob's notch and the glow turn
 * to the direction held. `extras` (home, self-test) sit at the lower corners.
 */
export function DpadRing({ jog, label, size = "pane", extras }: {
  jog: JogControl;
  /** Name of the platform, for the titles. */
  label: string;
  size?: keyof typeof SIZES;
  extras?: ReactNode;
}) {
  const { outer, inner } = SIZES[size];
  const [held, setHeld] = useState<number | null>(null);
  // The notch turns the short way and stays where the last move pointed.
  const angleRef = useRef(0);
  if (held !== null) {
    let target = held * 45;
    while (target - angleRef.current > 180) target -= 360;
    while (angleRef.current - target > 180) target += 360;
    angleRef.current = target;
  }
  const angle = angleRef.current;
  const middle = (inner + outer) / 2;
  const box = outer + 4;

  return (
    <div className={`dpad-ring ${size}`} style={{ "--outer": `${outer}px` } as CSSProperties} aria-label={`${label}: удерживайте направление`}>
      <div className="dpad-dial" style={{ width: outer * 2, height: outer * 2 }}>
        <i className="dpad-disc" />
        {DPAD_DIRECTIONS.map((direction, slot) => {
          const bound = jog.bind(direction);
          const offset = slotOffset(slot, middle, 8);
          const release = (handler: () => void) => () => {
            setHeld((current) => (current === slot ? null : current));
            handler();
          };
          return (
            <button
              key={direction}
              type="button"
              className={`dpad-seg ${slot % 2 ? "diagonal" : ""} ${held === slot ? "held" : ""}`}
              style={{ clipPath: `path("${wedgePath(slot, 8, inner, outer, 2.5, outer)}")` }}
              onPointerDown={(event) => {
                if (event.button === 0) setHeld(slot);
                bound.onPointerDown(event);
              }}
              onPointerUp={release(bound.onPointerUp)}
              onPointerCancel={release(bound.onPointerCancel)}
              onLostPointerCapture={release(bound.onLostPointerCapture)}
              aria-label={`${label}: ${NAMES[direction]}`}
              title={slot % 2 ? `${NAMES[direction]}: обе оси сразу · пока удерживаете` : `${NAMES[direction]} · пока удерживаете`}
            >
              <i className="dpad-arrow" style={{ left: outer + offset.x, top: outer + offset.y, rotate: `${slot * 45}deg` }} />
            </button>
          );
        })}
        <svg className="dpad-lines" viewBox={`${-box} ${-box} ${box * 2} ${box * 2}`} style={{ width: box * 2, height: box * 2, left: outer - box, top: outer - box }} aria-hidden="true">
          <circle className="groove" r={inner - 3} />
          <g className="glow" style={{ rotate: `${angle}deg`, opacity: held !== null ? 1 : 0 }}>
            <path d={arcPath(inner - 3, -16 * DEG, 16 * DEG)} />
          </g>
        </svg>
        <button type="button" className="dpad-hub" onClick={jog.stopNow} style={{ "--angle": `${angle}deg` } as CSSProperties} aria-label={`${label}: стоп`} title="Стоп обеих осей, качки и «домой» · Esc">
          <i className="notch" />
          <Square />
        </button>
      </div>
      {extras && <div className="dpad-extras">{extras}</div>}
    </div>
  );
}
