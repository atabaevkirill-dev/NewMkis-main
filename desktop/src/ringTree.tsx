import type { Dispatch, ReactNode, SetStateAction } from "react";
import {
  AlignCenter,
  ArrowLeftRight,
  Blend,
  Camera,
  CircleDot,
  Columns2,
  Columns3,
  Contrast,
  Crop,
  Crosshair,
  Droplet,
  Eye,
  Flame,
  FlipHorizontal2,
  FlipVertical2,
  Focus,
  Gauge,
  Grid2x2,
  Grid3x3,
  House,
  Image,
  Layers,
  Link,
  Maximize2,
  Minus,
  MonitorPlay,
  Mountain,
  Move,
  MoveHorizontal,
  MoveVertical,
  Palette,
  PanelTopOpen,
  Play,
  Power,
  Radar,
  RefreshCw,
  Repeat,
  Rows3,
  Ruler,
  Scaling,
  ScanEye,
  Settings2,
  SlidersHorizontal,
  Snowflake,
  Square,
  Stethoscope,
  Sun,
  Target,
  Thermometer,
  Timer,
  Trash2,
  Type,
  Video,
  Volume2,
  Waves,
  Wind,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { AlignmentView } from "./alignment";
import { BOS_LIMITS, BOS_REFERENCES, BOS_VIEWS } from "./bos";
import { ALIGNMENT_LIMITS, LENS_STEP_LIMITS, PLATFORM_LIMITS, RANGEFINDER_LIMITS, RETICLE_COLORS, RETICLE_LIMITS, RETICLE_STYLES, SIGHT_LIMITS, SIGHT_STYLES, profileError } from "./config";
import { addThirds, CROP_LIMITS, cropOf, cropToAspect, isCropped, keptSize, NO_CROP } from "./frame";
import { HIKROBOT_LIMITS } from "./gige";
import { OVERLAY_ANCHORS, OVERLAY_LIMITS, OVERLAY_MODES } from "./overlay";
import type { RingChoice, RingCommand, RingGroup, RingNode, RingNumber, RingOption, RingToggle } from "./RadialMenu";
import type { SystemTab } from "./SystemDrawer";
import { PALETTES } from "./thermal";
import type { JogControl } from "./useJog";
import type { AppConfig, CameraConfig, GuideAxis, GuideConfig, RangeSightStyle, ReticleConfig, ReticleStyle, RockingEvent, VideoView } from "./types";

/**
 * The settings reachable from the right-button ring: almost everything the drawers hold, except what is typed
 * (addresses, ports, logins, passwords, paths, names). Built anew on every render of the pane whose ring is open,
 * so every value it shows is the current one.
 */

interface Size {
  width: number;
  height: number;
}

export interface RingContext {
  camera: CameraConfig;
  config: AppConfig;
  setConfig: Dispatch<SetStateAction<AppConfig>>;
  names: { camera1: string; camera2: string; platform: string; rangefinder: string };
  patchCamera: (patch: Partial<CameraConfig>) => void;
  setReticles: (reticles: ReticleConfig[]) => void;
  linkReticles: (linked: boolean) => void;
  /** One lens step; returns what to flash. */
  lens: (mode: "zoom" | "focus", direction: 1 | -1) => string;
  /** Frame sizes of this camera and of the other one, when they deliver pictures. */
  frames: { own: Size | null; other: Size | null };
  streaming: boolean;
  setStreaming: (on: boolean) => void;
  restart: () => void;
  setView: (view: VideoView) => void;
  swap: () => void;
  openDrawer: () => void;
  openSystem: (tab: SystemTab) => void;
  addGuide: (axis: GuideAxis) => void;
  captureBos: () => void;
  alignment: AlignmentView;
  rangefinder: { continuous: boolean; once: () => void; setContinuous: (on: boolean) => void };
  recording: { active: boolean; start: () => void; stop: () => void; notReady: string | null };
  jog: JogControl;
  platform: { testing: boolean; test: () => void; rocking: RockingEvent | null; start: (index: number) => void; stop: () => void };
}

// ——— pictures of options ———

const glyph = (children: ReactNode) => (
  <svg className="glyph" viewBox="-9 -9 18 18" aria-hidden="true">
    {children}
  </svg>
);
const GAP_CROSS = "M-8 0H-3M3 0H8M0-8V-3M0 3V8";
export const RETICLE_GLYPHS: Record<ReticleStyle, ReactNode> = {
  circleCross: glyph(<><circle r="5" /><path d="M-8 0H8M0-8V8" /></>),
  cross: glyph(<path d="M-8 0H8M0-8V8" />),
  crossGap: glyph(<path d={GAP_CROSS} />),
  crossDot: glyph(<><path d={GAP_CROSS} /><circle r="1.3" className="solid" /></>),
  duplex: glyph(<><path d="M-8 0H-4M4 0H8M0-8V-4M0 4V8" className="bold" /><path d="M-4 0H4M0-4V4" className="thin" /></>),
  tee: glyph(<path d="M-8 0H8M0 0V8" />),
  circle: glyph(<circle r="6" />),
  dot: glyph(<circle r="2.2" className="solid" />),
  brackets: glyph(<path d="M-7-3V-7H-3M3-7H7V-3M7 3V7H3M-3 7H-7V3" />),
};
const SIGHT_GLYPHS: Record<RangeSightStyle, ReactNode> = {
  tactical: glyph(<><path d={GAP_CROSS} /><circle cx="-5.5" r=".9" className="solid" /><circle cx="5.5" r=".9" className="solid" /><circle cy="5.5" r=".9" className="solid" /></>),
  chevron: glyph(<><path d="M-5 4L0-2L5 4" /><path d="M0 4V8" /></>),
  box: glyph(<><path d="M-7-3V-6H-4M4-6H7V-3M7 3V6H4M-4 6H-7V3" /><path d="M-2 0H2M0-2V2" className="thin" /></>),
  collimator: glyph(<><circle r="5.5" className="thin" /><circle r="1.6" className="solid" /></>),
};
const gradient = (stops: [number, string][]) => `linear-gradient(90deg, ${stops.map(([at, color]) => `${color} ${Math.round(at * 100)}%`).join(", ")})`;
const COLOR_NAMES: Record<string, string> = {
  "#ffffff": "Белый",
  "#000000": "Чёрный",
  "#ff3b30": "Красный",
  "#ffd60a": "Жёлтый",
  "#22d3ee": "Бирюзовый",
  "#4da3ff": "Синий",
  "#f0a64a": "Янтарный",
  "#ff2d95": "Розовый",
};
const colorOptions = (current: string): RingOption[] => {
  const options = RETICLE_COLORS.map((color) => ({ value: color, label: COLOR_NAMES[color] ?? color, color }));
  // A colour chosen elsewhere (the drawer's picker) stays selectable.
  return options.some((option) => option.value === current) ? options : [...options, { value: current, label: current, color: current }];
};

// ——— node helpers ———

const group = (label: string, icon: ReactNode, children: (RingNode | null)[], live = false): RingGroup => ({ kind: "group", label, icon, children, live });
const toggle = (label: string, icon: ReactNode, value: boolean, set: (on: boolean) => void, disabled?: string | null): RingToggle => ({ kind: "toggle", label, icon, value, set, disabled });
const command = (label: string, icon: ReactNode, run: () => string | null | void, extra: Partial<RingCommand> = {}): RingCommand => ({ kind: "command", label, icon, run, ...extra });
const choice = (label: string, icon: ReactNode, value: string, options: RingOption[], set: (value: string) => void, disabled?: string | null): RingChoice => ({ kind: "choice", label, icon, value, options, set, disabled });
const number = (
  label: string,
  icon: ReactNode,
  value: number,
  range: readonly [number, number],
  step: number,
  unit: string,
  set: (value: number) => void,
  extra: Partial<RingNumber> = {},
): RingNumber => ({ kind: "number", label, icon, value, min: range[0], max: range[1], step, unit, set, ...extra });
const percent = (value: number) => `${Math.round(value * 100)} %`;
const signedPx = (value: number) => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(Math.round(value))} px`;
const seconds = (value: number) => (value >= 120 ? `${Math.round(value / 60)} мин` : `${Math.round(value)} с`);

// ——— the rings ———

/** A Hikrobot camera has a manual lens: its group holds exposure, gain and frame rate instead. */
function hikrobotRing({ camera, patchCamera }: RingContext): (RingNode | null)[] {
  const settings = camera.hikrobot;
  const patch = (update: Partial<typeof settings>) => patchCamera({ hikrobot: { ...settings, ...update } });
  return [
    toggle("Автовыдержка", <Sun />, settings.exposureAuto, (exposureAuto) => patch({ exposureAuto })),
    number("Выдержка", <Timer />, settings.exposureUs, HIKROBOT_LIMITS.exposureUs, 1, "мкс", (exposureUs) => patch({ exposureUs }), { curve: "log", disabled: settings.exposureAuto ? "Включена автовыдержка" : null }),
    number("Частота кадров", <Video />, settings.fps, [HIKROBOT_LIMITS.fps[0], 30], 1, "к/с", (fps) => patch({ fps })),
    null,
    toggle("Автоусиление", <Contrast />, settings.gainAuto, (gainAuto) => patch({ gainAuto })),
    number("Усиление", <Scaling />, settings.gainDb, [HIKROBOT_LIMITS.gainDb[0], 24], 0.1, "дБ", (gainDb) => patch({ gainDb }), { disabled: settings.gainAuto ? "Включено автоусиление" : null }),
    toggle("Биннинг 2×2", <Grid2x2 />, settings.binning, (binning) => patch({ binning })),
    null,
  ];
}

function lensRing(ctx: RingContext): (RingNode | null)[] {
  const { camera, patchCamera, lens } = ctx;
  if (camera.source === "hikrobot") return hikrobotRing(ctx);
  // The core has a digital zoom in whole steps; its lens is focused by hand.
  if (camera.source === "uce1212") {
    return [
      command("Зум +", <ZoomIn />, () => lens("zoom", 1), { keepOpen: true }), null, null, null,
      command("Зум −", <ZoomOut />, () => lens("zoom", -1), { keepOpen: true }), null, null, null,
    ];
  }
  return [
    command("Зум +", <ZoomIn />, () => lens("zoom", 1), { keepOpen: true }),
    number("Шаг зума", <Scaling />, camera.zoomStepPercent, LENS_STEP_LIMITS, 0.01, "%", (zoomStepPercent) => patchCamera({ zoomStepPercent }), { curve: "log" }),
    command("Фокус дальше", <Mountain />, () => lens("focus", 1), { keepOpen: true }),
    null,
    command("Зум −", <ZoomOut />, () => lens("zoom", -1), { keepOpen: true }),
    null,
    command("Фокус ближе", <Focus />, () => lens("focus", -1), { keepOpen: true }),
    number("Шаг фокуса", <Scaling />, camera.focusStepPercent, LENS_STEP_LIMITS, 0.01, "%", (focusStepPercent) => patchCamera({ focusStepPercent }), { curve: "log" }),
  ];
}

function reticleRing(ctx: RingContext, index: number): RingGroup {
  const { camera, setReticles } = ctx;
  const reticle = camera.reticles[index];
  const patch = (update: Partial<ReticleConfig>) => setReticles(camera.reticles.map((item, at) => (at === index ? { ...item, ...update } : item)));
  const size = (key: "width" | "height" | "radius", label: string, icon: ReactNode) =>
    number(label, icon, reticle[key], RETICLE_LIMITS[key], 1, "px", (value) => patch({ [key]: value }), { curve: "log" });
  const offset = (key: "offsetX" | "offsetY", label: string, icon: ReactNode) =>
    number(label, icon, reticle[key], RETICLE_LIMITS[key], 1, "px", (value) => patch({ [key]: value }), { format: signedPx });
  return group(
    `Прицел ${index + 1}`,
    <span className="tinted" style={{ color: reticle.color, opacity: reticle.enabled ? 1 : 0.4 }}>{RETICLE_GLYPHS[reticle.style]}</span>,
    [
      toggle("Показывать", <Eye />, reticle.enabled, (enabled) => patch({ enabled })),
      choice("Вид", <Crosshair />, reticle.style, RETICLE_STYLES.map((style) => ({ value: style.value, label: style.label, icon: RETICLE_GLYPHS[style.value] })), (style) => patch({ style: style as ReticleStyle })),
      choice("Цвет", <Palette />, reticle.color, colorOptions(reticle.color), (color) => patch({ color })),
      number("Толщина", <Minus />, reticle.thickness, RETICLE_LIMITS.thickness, 1, "px", (thickness) => patch({ thickness })),
      size("width", "Ширина", <MoveHorizontal />),
      size("height", "Высота", <MoveVertical />),
      size("radius", "Радиус", <CircleDot />),
      number("Зазор", <Columns3 />, reticle.gap, RETICLE_LIMITS.gap, 1, "px", (gap) => patch({ gap })),
      offset("offsetX", "Смещение ↔", <ArrowLeftRight />),
      offset("offsetY", "Смещение ↕", <MoveVertical />),
      number("Прозрачность", <Droplet />, reticle.opacity, RETICLE_LIMITS.opacity, 0.05, "", (opacity) => patch({ opacity }), { format: percent }),
      toggle("Ореол", <Sun />, reticle.outline, (outline) => patch({ outline })),
    ],
    reticle.enabled,
  );
}

function crosshairRing(ctx: RingContext): (RingNode | null)[] {
  const { camera, config, linkReticles } = ctx;
  const other = camera.id === "camera1" ? ctx.names.camera2 : ctx.names.camera1;
  return [
    ...camera.reticles.map((_, index) => reticleRing(ctx, index)),
    toggle(`Одинаковые с ${other}`, <Link />, config.reticlesLinked, linkReticles),
  ];
}

function pictureRing(ctx: RingContext): (RingNode | null)[] {
  const { camera, patchCamera, frames } = ctx;
  const common = [
    toggle("Зеркало ↔", <FlipHorizontal2 />, camera.flipX, (flipX) => patchCamera({ flipX })),
    toggle("Зеркало ↕", <FlipVertical2 />, camera.flipY, (flipY) => patchCamera({ flipY })),
    toggle("Надписи OSD", <Type />, camera.osd, (osd) => patchCamera({ osd })),
  ];
  if (camera.id === "camera1") {
    const crop = cropOf(camera);
    const other = ctx.names.camera2;
    return [
      ...common,
      group("Обрезка кадра", <Crop />, [
        command(`Как у ${other}`, <Columns2 />, () => {
          if (!frames.own || !frames.other) return "Обрезка: нужны кадры обеих камер";
          const next = cropToAspect(frames.own, frames.other.width / frames.other.height);
          patchCamera({ crop: next });
          return `Обрезка · ${keptSize(frames.own, next)}`;
        }, { keepOpen: true }),
        number("Ширина", <MoveHorizontal />, crop.width, CROP_LIMITS, 0.01, "", (width) => patchCamera({ crop: { ...crop, width } }), { format: percent }),
        command("Целиком", <Maximize2 />, () => {
          patchCamera({ crop: NO_CROP });
          return "Кадр целиком";
        }, { keepOpen: true, disabled: isCropped(crop) ? null : "Кадр и так целиком" }),
        number("Высота", <MoveVertical />, crop.height, CROP_LIMITS, 0.01, "", (height) => patchCamera({ crop: { ...crop, height } }), { format: percent }),
      ], isCropped(crop)),
    ];
  }
  const thermal = camera.thermal;
  const patchThermal = (update: Partial<CameraConfig["thermal"]>) => patchCamera({ thermal: { ...thermal, ...update } });
  const bos = thermal.bos;
  const patchBos = (update: Partial<typeof bos>) => patchThermal({ bos: { ...bos, ...update } });
  return [
    ...common,
    choice("Палитра", <Palette />, thermal.palette, PALETTES.map((palette) => ({ value: palette.id, label: palette.label, color: gradient(palette.stops) })), (palette) => patchThermal({ palette: palette as typeof thermal.palette })),
    toggle("Шкала температур", <Thermometer />, thermal.colorBar, (colorBar) => patchThermal({ colorBar })),
    toggle("Самая горячая точка", <Flame />, thermal.hotSpot, (hotSpot) => patchThermal({ hotSpot })),
    toggle("Самая холодная точка", <Snowflake />, thermal.coldSpot, (coldSpot) => patchThermal({ coldSpot })),
    group("Точки замера", <Target />, thermal.spots.map((spot, index) =>
      toggle(`Точка ${index + 1}`, <b className="digit">{index + 1}</b>, spot.enabled, (enabled) => patchThermal({ spots: thermal.spots.map((item, at) => (at === index ? { ...item, enabled } : item)) })),
    ), thermal.spots.some((spot) => spot.enabled)),
    choice("Единицы", <Thermometer />, thermal.unit, [
      { value: "camera", label: "Как у камеры", short: "кам" },
      { value: "celsius", label: "°C", short: "°C" },
      { value: "fahrenheit", label: "°F", short: "°F" },
    ], (unit) => patchThermal({ unit: unit as typeof thermal.unit })),
    group("Шлирен BOS", <Wind />, [
      toggle("BOS", <Power />, bos.enabled, (enabled) => patchBos({ enabled })),
      choice("Что показывать", <Eye />, bos.view, BOS_VIEWS.map((view) => ({ value: view.id, label: view.label, short: { magnitude: "|d|", horizontal: "dx", vertical: "dy", difference: "Δ" }[view.id] })), (view) => patchBos({ view: view as typeof bos.view })),
      choice("Фон", <Image />, bos.reference, BOS_REFERENCES.map((reference) => ({ value: reference.id, label: reference.label, short: reference.id === "fixed" ? "кадр" : "≈2 с" })), (reference) => patchBos({ reference: reference as typeof bos.reference })),
      number("Усиление", <Gauge />, bos.gain, BOS_LIMITS.gain, 1, "×", (gain) => patchBos({ gain }), { curve: "log" }),
      number("Окно", <Grid3x3 />, bos.window, BOS_LIMITS.window, 1, "px", (window) => patchBos({ window })),
      number("Усреднение", <Layers />, bos.average, BOS_LIMITS.average, 1, "кадр.", (average) => patchBos({ average })),
      number("Наложение", <Droplet />, bos.opacity, BOS_LIMITS.opacity, 0.05, "", (opacity) => patchBos({ opacity }), { format: percent }),
      command("Снять фон", <ScanEye />, () => {
        ctx.captureBos();
        return "BOS · снимаю фон";
      }, { keepOpen: true, disabled: !bos.enabled ? "Сначала включите BOS" : bos.reference !== "fixed" ? "Скользящий фон снимается сам" : null }),
    ], bos.enabled),
  ];
}

function alignmentRing(ctx: RingContext): (RingNode | null)[] {
  const { config, setConfig } = ctx;
  const alignment = config.alignment;
  const patch = (update: Partial<AppConfig["alignment"]>) => setConfig((current) => ({ ...current, alignment: { ...current.alignment, ...update } }));
  return [
    toggle("Сведение", <Power />, alignment.enabled, (enabled) => patch({ enabled })),
    number("Допуск", <Target />, alignment.tolerancePx, ALIGNMENT_LIMITS.tolerancePx, 0.5, "px", (tolerancePx) => patch({ tolerancePx }), { curve: "log" }),
    number("Удержание", <Timer />, alignment.stableMs, ALIGNMENT_LIMITS.stableMs, 100, "мс", (stableMs) => patch({ stableMs }), { format: (value) => `${(value / 1000).toFixed(1)} с`, curve: "log" }),
    number("Мин. совпадение", <Gauge />, alignment.minScore, ALIGNMENT_LIMITS.minScore, 0.05, "", (minScore) => patch({ minScore }), { format: (value) => value.toFixed(2) }),
    number("Масштаб от", <ZoomOut />, alignment.scaleMin, ALIGNMENT_LIMITS.scale, 0.1, "", (scaleMin) => patch({ scaleMin: Math.min(scaleMin, alignment.scaleMax - 0.1) }), { curve: "log", format: (value) => `×${value.toFixed(1)}` }),
    number("Масштаб до", <ZoomIn />, alignment.scaleMax, ALIGNMENT_LIMITS.scale, 0.1, "", (scaleMax) => patch({ scaleMax: Math.max(scaleMax, alignment.scaleMin + 0.1) }), { curve: "log", format: (value) => `×${value.toFixed(1)}` }),
    toggle("Звук при сведении", <Volume2 />, alignment.sound, (sound) => patch({ sound })),
  ];
}

function guidesRing(ctx: RingContext): (RingNode | null)[] {
  const { config, setConfig, addGuide, names } = ctx;
  const guides = config.guides;
  const patch = (update: Partial<GuideConfig>) => setConfig((current) => ({ ...current, guides: { ...current.guides, ...update } }));
  return [
    toggle("Линии", <Power />, guides.enabled, (enabled) => patch({ enabled, lines: enabled && guides.lines.length === 0 ? addThirds([]) : guides.lines })),
    command("+ Горизонтальная", <Rows3 />, () => addGuide("h"), { keepOpen: true }),
    command("+ Вертикальная", <Columns3 />, () => addGuide("v"), { keepOpen: true }),
    command("Сетка третей", <Grid3x3 />, () => {
      patch({ enabled: true, lines: addThirds(guides.lines) });
      return "Линии · сетка третей";
    }, { keepOpen: true }),
    command("Убрать все", <Trash2 />, () => {
      patch({ lines: [] });
      return "Линии убраны";
    }, { tone: "danger", keepOpen: true, disabled: guides.lines.length ? null : "Линий нет" }),
    choice("В каких окнах", <Columns2 />, guides.panes, [
      { value: "both", label: "В обоих", icon: <Columns2 /> },
      { value: "camera1", label: names.camera1, short: "01" },
      { value: "camera2", label: names.camera2, short: "02" },
    ], (panes) => patch({ panes: panes as GuideConfig["panes"] })),
    choice("Цвет", <Palette />, guides.color, colorOptions(guides.color), (color) => patch({ color })),
    number("Прозрачность", <Droplet />, guides.opacity, [0.1, 1], 0.05, "", (opacity) => patch({ opacity }), { format: percent }),
  ];
}

/** Everything that brings the two pictures together: one picture over the other, alignment, lines, crop. */
function matchRing(ctx: RingContext): (RingNode | null)[] {
  const { config, setConfig, names, frames, camera, patchCamera, alignment } = ctx;
  const overlay = config.overlay;
  const patch = (update: Partial<AppConfig["overlay"]>) => setConfig((current) => ({ ...current, overlay: { ...current.overlay, ...update } }));
  // The frames by camera, whichever pane the ring is on.
  const optical = camera.id === "camera1" ? frames.own : frames.other;
  const thermal = camera.id === "camera1" ? frames.other : frames.own;
  const measured = alignment.scale;
  // The scale is stored as optical px per thermal px; the knob shows how large the laid picture is on the pane it
  // lies over, so turning it up enlarges the picture either way.
  const forward = overlay.target === "camera1";
  const laid = forward ? names.camera2 : names.camera1;
  const base = forward ? names.camera1 : names.camera2;
  const toRatio = (scale: number) => (forward ? scale : 1 / scale);
  const fromRatio = (ratio: number) => Math.min(OVERLAY_LIMITS.scale[1], Math.max(OVERLAY_LIMITS.scale[0], forward ? ratio : 1 / ratio));
  const ratioLimits: [number, number] = forward ? [OVERLAY_LIMITS.scale[0], OVERLAY_LIMITS.scale[1]] : [0.1, 5];
  return [
    { ...toggle(`${laid} поверх ${base}`, <Layers />, overlay.enabled, (enabled) => patch({ enabled })), short: "Наложение" },
    choice("Наложить на", <ArrowLeftRight />, overlay.target, [
      { value: "camera1", label: names.camera1, short: "01" },
      { value: "camera2", label: names.camera2, short: "02" },
    ], (target) => patch({ target: target as AppConfig["overlay"]["target"], enabled: true })),
    number("Прозрачность", <Droplet />, overlay.opacity, OVERLAY_LIMITS.opacity, 0.05, "", (opacity) => patch({ opacity, enabled: true }), {
      format: percent,
      disabled: overlay.mode === "wipe" ? "Шторка показывает картинку без прозрачности" : null,
    }),
    choice("Режим наложения", <Blend />, overlay.mode, OVERLAY_MODES.map((mode) => ({ ...mode, icon: mode.value === "blend" ? <Blend /> : mode.value === "wipe" ? <Columns2 /> : <Contrast /> })), (mode) =>
      patch({ mode: mode as AppConfig["overlay"]["mode"], enabled: true }),
    ),
    choice("Привязка", <Crosshair />, overlay.anchor, OVERLAY_ANCHORS.map((anchor) => ({ ...anchor, icon: anchor.value === "axes" ? <Crosshair /> : <ScanEye /> })), (anchor) =>
      patch({ anchor: anchor as AppConfig["overlay"]["anchor"] }),
    ),
    number("Масштаб", <Scaling />, toRatio(measured ?? overlay.scale), ratioLimits, 0.01, "", (ratio) => patch({ scale: fromRatio(ratio) }), {
      curve: "log",
      format: (value) => `×${value.toFixed(2)}`,
      disabled: measured !== null ? `Масштаб даёт сведение: ×${toRatio(measured).toFixed(2)}` : null,
    }),
    { ...command("Масштаб по кадру", <Maximize2 />, () => {
      if (!optical || !thermal) return "Нужны кадры обеих камер";
      // The laid picture fitted into the pane's frame.
      const [over, under] = forward ? [thermal, optical] : [optical, thermal];
      const ratio = Math.min(under.width / over.width, under.height / over.height);
      patch({ scale: fromRatio(ratio), enabled: true });
      return `Масштаб ×${ratio.toFixed(2)}`;
    }, { keepOpen: true, disabled: measured !== null ? "Масштаб даёт сведение" : null }), short: "По кадру" },
    group("Сведение", <AlignCenter />, alignmentRing(ctx), config.alignment.enabled),
    group("Линии", <Grid3x3 />, guidesRing(ctx), config.guides.enabled),
    camera.id === "camera1"
      ? { ...command(`Кадр как у ${names.camera2}`, <Crop />, () => {
          if (isCropped(cropOf(camera))) {
            patchCamera({ crop: NO_CROP });
            return "Обрезка · выкл";
          }
          if (!frames.own || !frames.other) return "Обрезка: нужны кадры обеих камер";
          const crop = cropToAspect(frames.own, frames.other.width / frames.other.height);
          patchCamera({ crop });
          return `Обрезка · ${keptSize(frames.own, crop)}`;
        }, { keepOpen: true }), short: "Кадр" }
      : null,
  ];
}

function streamRing(ctx: RingContext): (RingNode | null)[] {
  const { camera, config, names, patchCamera } = ctx;
  return [
    toggle("Поток", <Video />, ctx.streaming, ctx.setStreaming),
    command("Переподключить", <RefreshCw />, () => {
      ctx.restart();
      return "Поток · переподключение";
    }),
    toggle("Подключать при запуске", <Play />, camera.autoConnect, (autoConnect) => patchCamera({ autoConnect })),
    choice("Что показывать", <MonitorPlay />, config.view, [
      { value: "both", label: "Обе камеры", icon: <Columns2 /> },
      { value: "camera1", label: names.camera1, short: "01" },
      { value: "camera2", label: names.camera2, short: "02" },
    ], (view) => ctx.setView(view as VideoView)),
    command("Поменять местами", <ArrowLeftRight />, () => {
      ctx.swap();
      return "Окна поменялись местами";
    }),
    command("Адрес и доступ…", <SlidersHorizontal />, () => ctx.openDrawer()),
  ];
}

function rangefinderRing(ctx: RingContext): (RingNode | null)[] {
  const { config, setConfig, camera, names, rangefinder } = ctx;
  const settings = config.rangefinder;
  const sight = settings.sight;
  const patch = (update: Partial<AppConfig["rangefinder"]>) => setConfig((current) => ({ ...current, rangefinder: { ...current.rangefinder, ...update } }));
  const patchSight = (update: Partial<typeof sight>) => setConfig((current) => ({ ...current, rangefinder: { ...current.rangefinder, sight: { ...current.rangefinder.sight, ...update } } }));
  const offset = sight.offsets[camera.id];
  const patchOffset = (update: Partial<typeof offset>) =>
    setConfig((current) => {
      const offsets = current.rangefinder.sight.offsets;
      return { ...current, rangefinder: { ...current.rangefinder, sight: { ...current.rangefinder.sight, offsets: { ...offsets, [camera.id]: { ...offsets[camera.id], ...update } } } } };
    });
  return [
    command("Замер", <Ruler />, () => {
      rangefinder.once();
      return `${names.rangefinder} · замер`;
    }, { keepOpen: true, tone: "accent", disabled: rangefinder.continuous ? "Идёт непрерывный замер" : null }),
    toggle("Непрерывный замер", <Repeat />, rangefinder.continuous, rangefinder.setContinuous),
    choice("Цель", <Target />, settings.targetMode, [
      { value: "first", label: "Первая", short: "1-я" },
      { value: "last", label: "Последняя", short: "посл" },
      { value: "multi", label: "До трёх", short: "×3" },
    ], (targetMode) => patch({ targetMode: targetMode as typeof settings.targetMode })),
    number("Частота", <Waves />, settings.frequencyHz, RANGEFINDER_LIMITS.frequencyHz, 1, "Гц", (frequencyHz) => patch({ frequencyHz })),
    number("Автостоп", <Timer />, settings.continuousSeconds, RANGEFINDER_LIMITS.continuousSeconds, 1, "с", (continuousSeconds) => patch({ continuousSeconds }), { curve: "log", format: seconds }),
    choice("Дальность на", <Eye />, settings.overlay, [
      { value: "both", label: "Обеих камерах", icon: <Columns2 /> },
      { value: "camera1", label: names.camera1, short: "01" },
      { value: "camera2", label: names.camera2, short: "02" },
      { value: "off", label: "Нигде", short: "нет" },
    ], (overlay) => patch({ overlay: overlay as typeof settings.overlay })),
    toggle("Замер после поворотки", <Move />, settings.rangeAfterJog, (rangeAfterJog) => patch({ rangeAfterJog })),
    group("Прицел дальномера", <span className="tinted" style={{ color: sight.color }}>{SIGHT_GLYPHS[sight.style]}</span>, [
      toggle("Прицел", <Power />, sight.enabled, (enabled) => patchSight({ enabled }), null),
      choice("Вид", <Crosshair />, sight.style, SIGHT_STYLES.map((style) => ({ value: style.value, label: style.label, icon: SIGHT_GLYPHS[style.value] })), (style) => {
        // Each sight starts in its own colour, as in the drawer.
        const picked = SIGHT_STYLES.find((item) => item.value === style);
        patchSight({ style: style as RangeSightStyle, ...(picked ? { color: picked.color } : {}) });
      }),
      choice("Цвет", <Palette />, sight.color, colorOptions(sight.color), (color) => patchSight({ color })),
      number("Размер", <Scaling />, sight.scale, SIGHT_LIMITS.scale, 5, "%", (scale) => patchSight({ scale })),
      number("Яркость", <Sun />, sight.brightness, SIGHT_LIMITS.brightness, 5, "%", (brightness) => patchSight({ brightness })),
      number(`Сдвиг ↔ · ${camera.id === "camera1" ? names.camera1 : names.camera2}`, <ArrowLeftRight />, offset.x, SIGHT_LIMITS.offset, 1, "px", (x) => patchOffset({ x }), { format: signedPx }),
      number(`Сдвиг ↕ · ${camera.id === "camera1" ? names.camera1 : names.camera2}`, <MoveVertical />, offset.y, SIGHT_LIMITS.offset, 1, "px", (y) => patchOffset({ y }), { format: signedPx }),
    ], sight.enabled),
  ];
}

function platformRing(ctx: RingContext): (RingNode | null)[] {
  const { config, setConfig, jog, platform } = ctx;
  const settings = config.jog;
  const patch = (update: Partial<AppConfig["jog"]>) => setConfig((current) => ({ ...current, jog: { ...current.jog, ...update } }));
  const running = platform.rocking?.state === "running";
  return [
    command("Домой", <House />, () => jog.home()),
    command("Самодиагностика", <Stethoscope />, () => platform.test(), { disabled: platform.testing ? "Самодиагностика уже идёт" : null }),
    command("Стоп", <Square />, () => {
      jog.stopNow();
      return "Стоп";
    }, { tone: "danger" }),
    number("Скорость PAN", <MoveHorizontal />, settings.panSpeed, [0.1, PLATFORM_LIMITS.panSpeed], 0.1, "°/с", (panSpeed) => patch({ panSpeed }), { curve: "log" }),
    number("Скорость TILT", <MoveVertical />, settings.tiltSpeed, [0.1, PLATFORM_LIMITS.tiltSpeed], 0.1, "°/с", (tiltSpeed) => patch({ tiltSpeed }), { curve: "log" }),
    toggle("Инверсия PAN", <FlipHorizontal2 />, settings.invertPan, (invertPan) => patch({ invertPan })),
    toggle("Инверсия TILT", <FlipVertical2 />, settings.invertTilt, (invertTilt) => patch({ invertTilt })),
    group("Позиция «домой»", <House />, [
      number("PAN", <MoveHorizontal />, settings.homePan, [-PLATFORM_LIMITS.pan, PLATFORM_LIMITS.pan], 1, "°", (homePan) => patch({ homePan })),
      null,
      number("TILT", <MoveVertical />, settings.homeTilt, [PLATFORM_LIMITS.tiltMin, PLATFORM_LIMITS.tiltMax], 1, "°", (homeTilt) => patch({ homeTilt })),
      null,
    ]),
    group("Качка", <Waves />, [
      ...config.profiles.slice(0, 11).map((profile, index) => command(profile.name || `Профиль ${index + 1}`, <Play />, () => platform.start(index), { disabled: profileError(profile) })),
      command("Стоп качки", <Square />, () => platform.stop(), { tone: "danger" }),
    ], running),
  ];
}

function systemRing(ctx: RingContext): (RingNode | null)[] {
  const { config, setConfig, recording, names } = ctx;
  const settings = config.recording;
  const patch = (update: Partial<AppConfig["recording"]>) => setConfig((current) => ({ ...current, recording: { ...current.recording, ...update } }));
  const locked = recording.active ? "Идёт запись" : null;
  const separate = settings.layout !== "split";
  return [
    recording.active
      ? command("Остановить запись", <Square />, () => recording.stop(), { tone: "danger" })
      : command("Начать запись", <CircleDot />, () => recording.start(), { tone: "accent", disabled: recording.notReady }),
    choice("Как писать", <Video />, settings.layout, [
      { value: "separate", label: "Раздельно · MP4 на камеру", icon: <Columns2 /> },
      { value: "split", label: "Сплит · одним файлом", icon: <Square /> },
      { value: "both", label: "Раздельно + сплит", icon: <Layers /> },
    ], (layout) => patch({ layout: layout as typeof settings.layout }), locked),
    toggle(`Писать ${names.camera1}`, <Camera />, settings.camera1, (camera1) => patch({ camera1 }), locked ?? (separate ? null : "Сплит пишет обе камеры")),
    toggle(`Писать ${names.camera2}`, <Camera />, settings.camera2, (camera2) => patch({ camera2 }), locked ?? (separate ? null : "Сплит пишет обе камеры")),
    toggle("Прицелы и линии в сплите", <Crosshair />, settings.splitReticles, (splitReticles) => patch({ splitReticles }), locked),
    toggle("Тепловизор в сплите", <Thermometer />, settings.splitThermal, (splitThermal) => patch({ splitThermal }), locked),
    number("Стоп через", <Timer />, settings.stopAfterMinutes, [0, 1440], 1, "мин", (stopAfterMinutes) => patch({ stopAfterMinutes }), {
      format: (value) => (value === 0 ? "нет" : `${value} мин`),
      disabled: locked,
    }),
    command("Настройки камеры…", <Settings2 />, () => ctx.openDrawer()),
    command("Система…", <PanelTopOpen />, () => ctx.openSystem("platform")),
  ];
}

/** The top ring, clockwise from the top. */
export function buildRing(ctx: RingContext): (RingNode | null)[] {
  const { config, camera, recording, rangefinder, platform } = ctx;
  return [
    camera.source === "hikrobot" ? group("Экспозиция", <Sun />, lensRing(ctx)) : group("Объектив", <ZoomIn />, lensRing(ctx)),
    group("Перекрестие", <Crosshair />, crosshairRing(ctx)),
    group("Картинка", camera.id === "camera2" ? <Palette /> : <Image />, pictureRing(ctx)),
    group("Совмещение", <Layers />, matchRing(ctx), config.overlay.enabled || config.alignment.enabled),
    group("Поток", <Video />, streamRing(ctx), ctx.streaming),
    group("Дальномер", <Radar />, rangefinderRing(ctx), rangefinder.continuous),
    group("Поворотка", <Move />, platformRing(ctx), platform.rocking?.state === "running"),
    group("Запись и система", <Settings2 />, systemRing(ctx), recording.active),
  ];
}
