import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode, RefObject, WheelEvent as ReactWheelEvent } from "react";
import { ArrowLeft, Minus, Plus, X } from "lucide-react";
import {
  arcPath,
  clampCentre,
  cycleOption,
  GESTURE_START,
  KNOB_INNER,
  KNOB_OUTER,
  KNOB_SWEEP,
  KNOB_TICKS,
  knobFraction,
  knobNudge,
  knobPointer,
  knobValue,
  radialSlot,
  RADIAL_SLOTS,
  RING_INNER,
  ringMiddle,
  ringOuter,
  slotOffset,
  stepDigits,
  wedgePath,
  type KnobScale,
  type Point,
} from "./radial";

export interface RingOption {
  value: string;
  label: string;
  /** A colour option: shown as the colour itself. */
  color?: string;
  /** A picture of the option (a palette ramp, a reticle). */
  icon?: ReactNode;
  /** Up to four characters shown in the button when there is neither colour nor icon. */
  short?: string;
}

interface RingBase {
  label: string;
  /** Shorter label for the segment when the full one does not fit (the callout always shows the full one). */
  short?: string;
  icon: ReactNode;
  /** Why it cannot be used right now: the button is dimmed and says so. */
  disabled?: string | null;
  /** Something in it is on or running: a dot on the button. */
  live?: boolean;
}

export type RingGroup = RingBase & { kind: "group"; children: (RingNode | null)[] };
export type RingCommand = RingBase & { kind: "command"; run: () => string | null | void; keepOpen?: boolean; tone?: "danger" | "accent" };
export type RingToggle = RingBase & { kind: "toggle"; value: boolean; set: (on: boolean) => void };
export type RingChoice = RingBase & { kind: "choice"; value: string; options: RingOption[]; set: (value: string) => void };
export type RingNumber = RingBase & KnobScale & { kind: "number"; value: number; unit: string; format?: (value: number) => string; set: (value: number) => void };
export type RingNode = RingGroup | RingCommand | RingToggle | RingChoice | RingNumber;

/** The value of a node as words: «вкл», «Железо», «2 px». */
export function valueText(node: RingNode): string | null {
  switch (node.kind) {
    case "toggle":
      return node.value ? "вкл" : "выкл";
    case "choice":
      return node.options.find((option) => option.value === node.value)?.label ?? null;
    case "number":
      return node.format ? node.format(node.value) : `${node.value.toFixed(stepDigits(node.step))}${node.unit ? ` ${node.unit}` : ""}`;
    default:
      return null;
  }
}

type Level =
  | { kind: "items"; items: (RingNode | null)[]; slots: number }
  | { kind: "options"; node: RingChoice }
  | { kind: "knob"; node: RingNumber };

/** The level a path leads to and the names along it; a path the tree no longer has leads back to the top. */
function resolve(root: (RingNode | null)[], path: number[]): { level: Level; crumbs: string[]; path: number[] } {
  let items = root;
  const crumbs: string[] = [];
  for (let depth = 0; depth < path.length; depth += 1) {
    const node = items[path[depth]];
    if (!node) break;
    crumbs.push(node.label);
    const rest = path.slice(0, depth + 1);
    if (node.kind === "group") {
      items = node.children;
      if (depth === path.length - 1) return { level: { kind: "items", items, slots: Math.max(2, items.length) }, crumbs, path: rest };
      continue;
    }
    if (node.kind === "choice" && depth === path.length - 1) return { level: { kind: "options", node }, crumbs, path: rest };
    if (node.kind === "number" && depth === path.length - 1) return { level: { kind: "knob", node }, crumbs, path: rest };
    break;
  }
  return { level: { kind: "items", items: root, slots: RADIAL_SLOTS }, crumbs: [], path: [] };
}

export interface RadialState {
  /** Where the right button went down, pane px: gesture directions are measured from here. */
  origin: Point;
  /** Where the rings are drawn: the origin moved inside the pane, the same for every level. */
  centre: Point;
  /** gesture: the right button is held and its direction picks; open: waits for clicks. */
  mode: "gesture" | "open";
  slot: number | null;
  /** Indices of the groups (and the choice or number last) opened from the top ring. */
  path: number[];
  /** Size of the pane: the callout goes to the side that has room. */
  pane: { width: number; height: number };
}

/**
 * The right button on the picture, as in 3D editors: a click opens the top ring of settings around the cursor; a
 * drag with the button held lights the item in its direction and picks it on release (inside the centre: nothing).
 * Items open further rings, choices open a ring of their options, numbers open a knob. The wheel turned with the
 * right button held stays focusing and opens nothing.
 */
export function useRadialMenu(paneRef: RefObject<HTMLDivElement | null>, root: (RingNode | null)[], notify: (text: string) => void, onActive?: (active: boolean) => void) {
  const [menu, setMenu] = useState<RadialState | null>(null);
  const menuRef = useRef(menu);
  menuRef.current = menu;
  const rootRef = useRef(root);
  rootRef.current = root;
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  // The owner builds the tree only while the ring is in use: told when a press starts and when the ring is gone.
  const activeRef = useRef(onActive);
  activeRef.current = onActive;
  const press = useRef<{ origin: Point; wheel: boolean } | null>(null);

  const local = useCallback((event: { clientX: number; clientY: number }): Point => {
    const rect = paneRef.current?.getBoundingClientRect();
    return rect ? { x: event.clientX - rect.left, y: event.clientY - rect.top } : { x: event.clientX, y: event.clientY };
  }, [paneRef]);
  const place = useCallback((origin: Point, mode: RadialState["mode"], slot: number | null): RadialState => {
    const element = paneRef.current;
    const pane = element ? { width: element.clientWidth, height: element.clientHeight } : { width: 0, height: 0 };
    const centre = element ? clampCentre(origin, pane) : origin;
    return { origin, centre, mode, slot, path: [], pane };
  }, [paneRef]);

  const close = useCallback(() => {
    press.current = null;
    setMenu(null);
    activeRef.current?.(false);
  }, []);
  /** One level up; from the top ring: closed. */
  const back = useCallback(() => {
    const current = menuRef.current;
    if (!current || !current.path.length) return close();
    setMenu({ ...current, mode: "open", slot: null, path: current.path.slice(0, -1) });
  }, [close]);
  /** The dial dragged by its knob to another place of the pane. */
  const moveTo = useCallback((centre: Point) => {
    setMenu((current) => (current ? { ...current, centre: clampCentre(centre, current.pane) } : current));
  }, []);
  const open = useCallback((path: number[]) => {
    setMenu((current) => (current ? { ...current, mode: "open", slot: null, path } : current));
  }, []);

  /** An item of the level shown picked: a click on it, or the end of a gesture. */
  const pick = useCallback((slot: number | null) => {
    const current = menuRef.current;
    if (!current || slot === null) {
      if (current?.mode === "gesture") close();
      return;
    }
    const { level, path } = resolve(rootRef.current, current.path);
    const say = notifyRef.current;
    if (level.kind === "options") {
      const option = level.node.options[slot];
      if (!option) return;
      level.node.set(option.value);
      say(`${level.node.label} · ${option.label}`);
      return back();
    }
    if (level.kind !== "items") return;
    const node = level.items[slot];
    if (!node) return current.mode === "gesture" ? close() : undefined;
    if (node.disabled) {
      say(node.disabled);
      return current.mode === "gesture" ? close() : undefined;
    }
    switch (node.kind) {
      case "group":
      case "choice":
      case "number":
        return open([...path, slot]);
      case "toggle":
        node.set(!node.value);
        say(`${node.label} · ${node.value ? "выкл" : "вкл"}`);
        return current.mode === "gesture" ? close() : undefined;
      case "command": {
        const message = node.run();
        if (message) say(message);
        return node.keepOpen && current.mode === "open" ? undefined : close();
      }
    }
  }, [back, close, open]);

  const down = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 2) return;
    // Buttons and fields over the picture (D-pad, the rings themselves) keep their own right click.
    if ((event.target as HTMLElement).closest("button, input, select, .video-dpad, .radial, .overlay-wipe")) return;
    press.current = { origin: local(event), wheel: false };
    setMenu(null);
    activeRef.current?.(true);
    try {
      // The drag keeps reporting even when it leaves the pane.
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer tracks: the gesture then ends at the pane's edge.
    }
  }, [local]);
  const move = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const held = press.current;
    if (!held || held.wheel) return;
    const point = local(event);
    const dx = point.x - held.origin.x;
    const dy = point.y - held.origin.y;
    const current = menuRef.current;
    if (current?.mode === "gesture") {
      const slot = radialSlot(dx, dy);
      if (slot !== current.slot) setMenu({ ...current, slot });
    } else if (Math.hypot(dx, dy) >= GESTURE_START) {
      setMenu(place(held.origin, "gesture", radialSlot(dx, dy)));
    }
  }, [local, place]);
  const up = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 2) return;
    const held = press.current;
    press.current = null;
    if (!held) return;
    if (held.wheel) return close();
    if (menuRef.current?.mode === "gesture") {
      const point = local(event);
      return pick(radialSlot(point.x - held.origin.x, point.y - held.origin.y));
    }
    setMenu(place(held.origin, "open", null));
  }, [close, local, pick, place]);
  /** A wheel turn outside the rings closes them; with the right button held it is focusing, not a gesture. */
  const wheel = useCallback(() => {
    if (!press.current) return close();
    press.current.wheel = true;
    setMenu(null);
  }, [close]);

  const shown = menu !== null;
  useEffect(() => {
    if (!shown) return;
    const onKey = (event: KeyboardEvent) => {
      // Esc closes the rings; the global handler still makes it the emergency stop.
      if (event.key === "Escape") close();
      if (event.key === "Backspace") back();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [shown, close, back]);

  return { menu, down, move, up, wheel, close, back, pick, moveTo };
}

// ——— drawing: a dial of segments around a knob ———

/** How far the knob has to travel before a press on it moves the dial instead of going back. */
const DRAG_START = 4;

/**
 * The knob in the middle: a click goes back (or closes), a drag carries the whole dial to another place, so it
 * does not hide what the operator is looking at.
 */
function useHubDrag(centre: Point, onMove: (centre: Point) => void, onClick: () => void) {
  const drag = useRef<{ x: number; y: number; centre: Point; moved: boolean } | null>(null);
  return {
    onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
      if (event.button !== 0) return;
      drag.current = { x: event.clientX, y: event.clientY, centre, moved: false };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove: (event: ReactPointerEvent<HTMLButtonElement>) => {
      const held = drag.current;
      if (!held) return;
      const dx = event.clientX - held.x;
      const dy = event.clientY - held.y;
      if (!held.moved && Math.hypot(dx, dy) < DRAG_START) return;
      held.moved = true;
      onMove({ x: held.centre.x + dx, y: held.centre.y + dy });
    },
    onPointerUp: () => {
      const held = drag.current;
      drag.current = null;
      if (held && !held.moved) onClick();
    },
    onPointerCancel: () => {
      drag.current = null;
    },
    title: "Щелчок — назад · тяните — переместить кольцо",
  };
}

const DEG = Math.PI / 180;
const CARD_WIDTH = 128;
const CARD_GAP = 12;
/** Room the segment label has: about the chord at the middle of the segment. */
const labelWidth = (slots: number) => Math.min(74, Math.max(34, 2 * ringMiddle(slots) * Math.sin(Math.PI / slots) - 2));

/** The label a segment shows: the short one, else the whole label when it is short, else its first word. */
function segmentLabel(node: RingNode | null, option: RingOption | null): string {
  if (option) return option.label;
  if (!node) return "";
  if (node.short) return node.short;
  return node.label.length <= 11 ? node.label : node.label.split(/\s+/)[0];
}

/** A band of a ring between two angles (radians, clockwise from the top), as an SVG path around (0, 0). */
function band(inner: number, outer: number, from: number, to: number): string {
  const point = (radius: number, angle: number) => `${(Math.sin(angle) * radius).toFixed(2)} ${(-Math.cos(angle) * radius).toFixed(2)}`;
  const large = to - from > Math.PI ? 1 : 0;
  return `M ${point(outer, from)} A ${outer} ${outer} 0 ${large} 1 ${point(outer, to)} L ${point(inner, to)} A ${inner} ${inner} 0 ${large} 0 ${point(inner, from)} Z`;
}

/** What the middle of a segment shows: a value for numbers, a colour, an option picture, else the icon. */
function Face({ node, option }: { node: RingNode | null; option: RingOption | null }) {
  if (option) {
    if (option.color) return <i className="swatch" style={{ background: option.color }} />;
    if (option.icon) return <>{option.icon}</>;
    return <b className="short">{option.short ?? option.label.slice(0, 3)}</b>;
  }
  if (!node) return null;
  if (node.kind === "number") {
    const text = valueText(node) ?? "";
    // The unit goes to the callout: the segment shows the figure.
    const figure = node.format ? text.replace(/\s*(px|%|°\/с|°|с|мс|мин|Гц|×)$/u, "") : node.value.toFixed(stepDigits(node.step));
    return <b className={`figure ${figure.length > 5 ? "long" : ""}`}>{figure}</b>;
  }
  if (node.kind === "choice") {
    const picked = node.options.find((item) => item.value === node.value);
    if (picked?.color) return <i className="swatch" style={{ background: picked.color }} />;
    if (picked?.icon) return <>{picked.icon}</>;
    if (picked?.short) return <b className="short">{picked.short}</b>;
  }
  return <>{node.icon}</>;
}

/** What a click on a node does, for the callout. */
function hintOf(node: RingNode | null, option: RingOption | null): string {
  if (option) return "щелчок — выбрать";
  if (!node) return "";
  if (node.disabled) return node.disabled;
  switch (node.kind) {
    case "group":
      return "открыть ›";
    case "choice":
      return "щелчок — список · колесо — следующий";
    case "number":
      return "колесо ± · щелчок — крутилка";
    case "toggle":
      return "щелчок — переключить";
    case "command":
      return node.keepOpen ? "щелчок — выполнить, кольцо остаётся" : "щелчок — выполнить";
  }
}

interface Entry {
  key: string;
  node: RingNode | null;
  option: RingOption | null;
  label: string;
  state: string | null;
  on: boolean;
  led: boolean;
  classes: string;
}

/** The knob of a number: an LED ring lit up to the value, dragged along, turned by the wheel; − and + in its gap. */
function Knob({ node, hub }: { node: RingNumber; hub: ReturnType<typeof useHubDrag> }) {
  const dragging = useRef(false);
  const fraction = knobFraction(node.value, node);
  // A range across zero lights from zero (offsets), otherwise from the start.
  const zero = node.min < 0 && node.max > 0 ? knobFraction(0, { ...node, curve: "linear" }) : 0;
  const low = Math.min(zero, fraction);
  const high = Math.max(zero, fraction);
  const start = -KNOB_SWEEP / 2;
  const step = KNOB_SWEEP / KNOB_TICKS;
  const setFrom = (event: ReactPointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const next = knobValue(knobPointer(event.clientX - (box.left + box.width / 2), event.clientY - (box.top + box.height / 2)), node);
    if (next !== node.value) node.set(next);
  };
  const nudge = (direction: 1 | -1, coarse: boolean) => {
    const next = knobNudge(node.value, direction, node, coarse);
    if (next !== node.value) node.set(next);
  };
  const size = (KNOB_OUTER + 14) * 2;
  const text = valueText(node) ?? "";
  const [figure, ...unit] = text.split(" ");
  const angle = start + fraction * KNOB_SWEEP;
  return (
    <div className="dial-knob" onWheel={(event: ReactWheelEvent) => event.deltaY !== 0 && nudge(event.deltaY < 0 ? 1 : -1, event.shiftKey)}>
      <svg
        className="knob-ring"
        viewBox={`${-size / 2} ${-size / 2} ${size} ${size}`}
        style={{ width: size, height: size, left: -size / 2, top: -size / 2 }}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          dragging.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          setFrom(event);
        }}
        onPointerMove={(event) => dragging.current && setFrom(event)}
        onPointerUp={() => {
          dragging.current = false;
        }}
        role="slider"
        aria-label={node.label}
        aria-valuemin={node.min}
        aria-valuemax={node.max}
        aria-valuenow={node.value}
        aria-valuetext={text}
      >
        <circle className="bezel" r={KNOB_OUTER + 12} />
        <circle className="groove" r={KNOB_INNER - 8} />
        {Array.from({ length: KNOB_TICKS }, (_, index) => {
          const middle = (index + 0.5) / KNOB_TICKS;
          const lit = middle >= low - 0.5 / KNOB_TICKS && middle <= high + 0.5 / KNOB_TICKS && high - low > 0.0005;
          const from = (start + index * step + 1.1) * DEG;
          const to = (start + (index + 1) * step - 1.1) * DEG;
          const edge = lit && Math.abs(middle - fraction) < 0.5 / KNOB_TICKS + 0.0001;
          return <path key={index} className={`tick ${lit ? "lit" : ""} ${edge ? "edge" : ""}`} d={band(KNOB_INNER, KNOB_OUTER, from, to)} />;
        })}
        <path className="needle" d={arcPath(KNOB_OUTER + 6, (angle - 3) * DEG, (angle + 3) * DEG)} />
      </svg>
      <button type="button" className="dial-hub value" {...hub} aria-label="Назад" style={{ "--angle": `${angle}deg` } as CSSProperties}>
        <i className="notch" />
        <strong className={figure.length > 5 ? "long" : ""}>{figure}</strong>
        {unit.length > 0 && <small>{unit.join(" ")}</small>}
      </button>
      <button type="button" className="knob-step minus" onClick={(event) => nudge(-1, event.shiftKey)} aria-label="Меньше">
        <Minus />
      </button>
      <button type="button" className="knob-step plus" onClick={(event) => nudge(1, event.shiftKey)} aria-label="Больше">
        <Plus />
      </button>
    </div>
  );
}

/**
 * The dial: segments around a knob, lit from above; the segment pointed at comes forward and the knob's notch
 * turns to it; a callout beside the dial says what it is and holds. Deeper levels spin in at the same place.
 */
export function RadialMenu({ menu, root, title, onPick, onBack, onClose, onMove }: {
  menu: RadialState;
  root: (RingNode | null)[];
  title: string;
  onPick: (slot: number) => void;
  onBack: () => void;
  onClose: () => void;
  onMove: (centre: Point) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const { level, crumbs, path } = resolve(root, menu.path);
  const levelKey = path.join(".");
  // A new level starts with nothing pointed at.
  useEffect(() => setHover(null), [levelKey]);
  const hot = menu.mode === "gesture" ? menu.slot : hover;
  const hub = useHubDrag(menu.centre, onMove, path.length ? onBack : onClose);

  const entries: Entry[] = [];
  if (level.kind === "items") {
    level.items.forEach((node, slot) => {
      if (!node) return void entries.push({ key: `e${slot}`, node: null, option: null, label: "", state: null, on: false, led: false, classes: "d-empty" });
      const on = node.kind === "toggle" && node.value;
      const tone = node.kind === "command" && node.tone ? node.tone : "";
      entries.push({
        key: `n${slot}`,
        node,
        option: null,
        label: node.label,
        state: valueText(node),
        on,
        led: node.kind === "toggle" || Boolean(node.live),
        // Prefixed: the app already has .toggle, .danger and the like.
        classes: [`d-${node.kind}`, on ? "d-on" : "", node.live ? "d-live" : "", node.disabled ? "d-off" : "", tone ? `d-${tone}` : ""].join(" "),
      });
    });
  } else if (level.kind === "options") {
    level.node.options.forEach((option, slot) => {
      const on = option.value === level.node.value;
      entries.push({ key: `o${slot}`, node: null, option, label: option.label, state: null, on, led: on, classes: `d-option ${on ? "d-on" : ""}` });
    });
  }
  const slots = level.kind === "items" ? level.slots : Math.max(2, entries.length);
  const outer = ringOuter(slots);
  const middle = ringMiddle(slots);
  const span = 360 / slots;

  // The knob's notch and the glow turn the short way to the segment pointed at, and stay when it is left.
  const angleRef = useRef(0);
  if (hot !== null && entries[hot]?.label) {
    let target = hot * span;
    while (target - angleRef.current > 180) target -= 360;
    while (angleRef.current - target > 180) target += 360;
    angleRef.current = target;
  }
  const angle = angleRef.current;

  const hotEntry = hot !== null && entries[hot]?.label ? entries[hot] : null;
  // The callout goes beside the dial, on the side of the segment when there is room there.
  const hotAngle = hot !== null ? hot * span * DEG : 0;
  const roomRight = menu.pane.width - menu.centre.x - outer - CARD_GAP;
  const roomLeft = menu.centre.x - outer - CARD_GAP;
  const wantRight = Math.sin(hotAngle) >= -0.01;
  const side = (wantRight ? roomRight : roomLeft) >= CARD_WIDTH ? (wantRight ? 1 : -1) : (wantRight ? roomLeft : roomRight) >= CARD_WIDTH ? (wantRight ? -1 : 1) : 0;
  const cardY = Math.max(-outer + 22, Math.min(outer - 22, -Math.cos(hotAngle) * (outer - 8)));
  const crumbText = [title, ...crumbs].join(" › ");
  const range = level.kind === "knob" ? `${level.node.min} … ${level.node.max}${level.node.unit ? ` ${level.node.unit}` : ""}` : null;
  const detail = level.kind === "knob"
    ? `${range} · тяните по дуге · колесо · Shift ×10`
    : hotEntry && side === 0
      ? `${hotEntry.label}${hotEntry.state ? ` · ${hotEntry.state}` : ""}`
      : path.length
        ? "центр или правая кнопка — назад · центр тянется · Esc — закрыть"
        : "щелчок или жест · колесо меняет значение · центр тянется";

  /** The wheel over a segment changes its value in place: numbers step, choices go round. */
  const onSegmentWheel = (event: ReactWheelEvent, node: RingNode | null) => {
    if (!node || node.disabled || event.deltaY === 0) return;
    const direction: 1 | -1 = event.deltaY < 0 ? 1 : -1;
    if (node.kind === "number") {
      const next = knobNudge(node.value, direction, node, event.shiftKey);
      if (next !== node.value) node.set(next);
    } else if (node.kind === "choice") {
      node.set(cycleOption(node.options.map((option) => option.value), node.value, direction));
    }
  };

  return (
    <>
      {menu.mode === "open" && (
        <div
          className="radial-catcher"
          onPointerDown={(event) => {
            event.stopPropagation();
            if (event.button === 2) onBack();
            else onClose();
          }}
          onContextMenu={(event) => event.preventDefault()}
        />
      )}
      <div
        className={`radial ${menu.mode}`}
        style={{ left: menu.centre.x, top: menu.centre.y }}
        role="menu"
        aria-label={crumbText}
        onPointerDown={(event) => {
          if (event.button !== 2) return;
          event.stopPropagation();
          onBack();
        }}
        onContextMenu={(event) => event.preventDefault()}
      >
        <div key={levelKey} className={`dial-level ${level.kind}`}>
          {level.kind === "knob" ? (
            <Knob node={level.node} hub={hub} />
          ) : (
            <>
              <div className="dial-shadow" style={{ width: outer * 2, height: outer * 2, left: -outer, top: -outer }} />
              {entries.map((entry, slot) => {
                if (!entry.label) return null;
                const a = slot * span * DEG;
                const offset = slotOffset(slot, middle, slots);
                return (
                  <button
                    key={entry.key}
                    type="button"
                    role="menuitem"
                    className={`dial-seg ${entry.classes} ${slot === hot ? "d-hot" : ""}`}
                    style={{
                      width: outer * 2,
                      height: outer * 2,
                      left: -outer,
                      top: -outer,
                      clipPath: `path("${wedgePath(slot, slots, RING_INNER, outer, 3, outer)}")`,
                      "--dx": `${(Math.sin(a) * 5).toFixed(1)}px`,
                      "--dy": `${(-Math.cos(a) * 5).toFixed(1)}px`,
                      animationDelay: `${slot * 16}ms`,
                    } as CSSProperties}
                    onClick={() => onPick(slot)}
                    onPointerEnter={() => setHover(slot)}
                    onPointerLeave={() => setHover((current) => (current === slot ? null : current))}
                    onWheel={(event) => onSegmentWheel(event, entry.node)}
                    aria-label={entry.state ? `${entry.label}: ${entry.state}` : entry.label}
                    aria-pressed={entry.node?.kind === "toggle" || entry.option ? entry.on : undefined}
                  >
                    <span className="seg-face" style={{ left: outer + offset.x, top: outer + offset.y, width: labelWidth(slots) }}>
                      <span className="seg-icon"><Face node={entry.node} option={entry.option} /></span>
                      <span className="seg-label">{segmentLabel(entry.node, entry.option)}</span>
                    </span>
                    {entry.led && <i className="seg-led" style={{ left: outer + Math.sin(a) * (RING_INNER + 7), top: outer - Math.cos(a) * (RING_INNER + 7) }} />}
                    {entry.node?.kind === "group" && (
                      <i className="seg-more" style={{ left: outer + Math.sin(a) * (outer - 7), top: outer - Math.cos(a) * (outer - 7), rotate: `${slot * span - 45}deg` }} />
                    )}
                  </button>
                );
              })}
              <svg className="dial-lines" viewBox={`${-outer - 8} ${-outer - 8} ${outer * 2 + 16} ${outer * 2 + 16}`} style={{ width: outer * 2 + 16, height: outer * 2 + 16, left: -outer - 8, top: -outer - 8 }} aria-hidden="true">
                <circle className="groove" r={RING_INNER - 6} />
                <g className="glow" style={{ rotate: `${angle}deg`, opacity: hotEntry ? 1 : 0 }}>
                  <path d={arcPath(RING_INNER - 6, (-span / 2 + 6) * DEG, (span / 2 - 6) * DEG)} />
                </g>
              </svg>
              <button type="button" className="dial-hub" {...hub} aria-label={path.length ? "Назад" : "Закрыть"} style={{ "--angle": `${angle}deg` } as CSSProperties}>
                <i className="notch" />
                {path.length ? <ArrowLeft /> : <X />}
              </button>
              {hotEntry && side !== 0 && (
                <>
                  <svg className="dial-leader" aria-hidden="true">
                    <polyline
                      points={[
                        `${(Math.sin(hotAngle) * (outer + 3)).toFixed(1)},${(-Math.cos(hotAngle) * (outer + 3)).toFixed(1)}`,
                        `${side * (outer + 5)},${cardY.toFixed(1)}`,
                        `${side * (outer + CARD_GAP)},${cardY.toFixed(1)}`,
                      ].join(" ")}
                    />
                    <circle cx={(Math.sin(hotAngle) * (outer + 3)).toFixed(1)} cy={(-Math.cos(hotAngle) * (outer + 3)).toFixed(1)} r="2" />
                  </svg>
                  <div
                    key={hotEntry.key}
                    className={`dial-card ${hotEntry.classes}`}
                    style={{ top: cardY, left: side > 0 ? outer + CARD_GAP : -outer - CARD_GAP - CARD_WIDTH, width: CARD_WIDTH }}
                  >
                    <span className="card-icon"><Face node={hotEntry.node} option={hotEntry.option} /></span>
                    <span className="card-text">
                      <strong>{hotEntry.label}</strong>
                      {hotEntry.state && <em>{hotEntry.state}</em>}
                      <small>{hintOf(hotEntry.node, hotEntry.option)}</small>
                    </span>
                  </div>
                </>
              )}
            </>
          )}
        </div>
        <div className="radial-caption" style={{ top: (level.kind === "knob" ? KNOB_OUTER + 22 : outer + 14) }}>
          <small>{crumbText}</small>
          <span>{detail}</span>
        </div>
      </div>
    </>
  );
}
