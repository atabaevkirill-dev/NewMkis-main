import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { CSSProperties, MutableRefObject, PointerEvent as ReactPointerEvent } from "react";
import { AlignCenter, ArrowLeftRight, CircleDot, Columns2, Crosshair, Grid3x3, GripVertical, House, PanelTopOpen, Pencil, Save, SlidersHorizontal, Square, Stethoscope, Target, X } from "lucide-react";
import { version } from "../package.json";
import { discoverCameras, inTauri, loadConfig, runPlatformSelfTest, startRockingProfile, stopRockingProfile, onRangefinder, onRecordingState, onRockingState, persistConfig, printPage, probeModules, rangefinderContinuous, rangefinderMeasure, rangefinderTargetMode, startRecording, stopRecording } from "./api";
import { INITIAL_RANGEFINDER, SETTLE_MS, addFaults, addTarget, describeCode, formatMetres, mainTarget, rangeAnchor, rangeDisplay, rangeLabel, type RangeDisplay } from "./rangefinder";
import { RangeReadout } from "./RangeReadout";
import { RangeSight } from "./RangeSight";
import { lensErrorText, lensStep, onLensSettled } from "./lens";
import { controlPort, isGige } from "./gige";
import type { BosEvent } from "./bos";
import { CameraDrawer } from "./CameraDrawer";
import { MAX_TITLE_LENGTH, OFF_STATS, createDefaultConfig, listModules, moduleName, profileError } from "./config";
import { PrintReport } from "./PrintReport";
import { ReticleLayer } from "./Reticle";
import { addGuide, cropClip, cropOf, frameLayout, guidesOn, isCropped, MAX_GUIDES } from "./frame";
import { RadialMenu, useRadialMenu, type RingNode } from "./RadialMenu";
import { DpadRing } from "./DpadRing";
import { buildRing } from "./ringTree";
import { PictureOverlay } from "./PictureOverlay";
import { GuideLayer, usePaneSize } from "./GuideLayer";
import { buildReport, reportFileStamp, selfTestRecord, testKey } from "./report";
import { SystemDrawer, type SystemTab } from "./SystemDrawer";
import { useJog, type JogControl } from "./useJog";
import type { AxisError } from "./alignment";
import type { AppConfig, CameraConfig, FoundCamera, GuideAxis, GuideConfig, GuideLine, ModuleView, ThermalOverlayConfig, Notify, ProbeResult, RangeSightConfig, RangefinderStatus, RecordingEvent, ReticleConfig, RockingEvent, TestRecord, ThermalReadings, ThermalSpot, VideoStats, VideoView } from "./types";
import { VideoSurface } from "./VideoSurface";
import { PaletteFilters, ThermalLayer } from "./ThermalLayer";
import { paletteFilter } from "./thermal";
import { Countdown } from "./ui";
import { SplitRecorder, type SplitSource, type SplitStatus } from "./splitRecorder";
import { beep, signed, type AlignmentView } from "./alignment";
import { useAlignment } from "./useAlignment";

type Drawer = "camera1" | "camera2" | null;
type Notice = { text: string; tone: "info" | "error" };

const PROBE_INTERVAL_MS = 5000;
const NOTICE_MS = 5000;
/** The configuration is written this long after the last change (typing a field is one write, not one per key). */
const AUTOSAVE_MS = 600;
/** A camera in error looks for a replacement in the network at most this often. */
const REPLACE_SEARCH_MS = 20_000;
/** A wheel event this large is one notch (Chromium on Windows reports 100 px per notch). */
const NOTCH_DELTA = 30;
/** Small deltas (touchpad) that add up to one step. */
const NOTCH_PIXELS = 100;
/** Divider released this close to an edge (percent of the stage): the squeezed camera is hidden. */
const COLLAPSE_PERCENT = 12;
/** After the thermal lens stops: time for the picture to settle before a new BOS reference. */
const LENS_SETTLE_MS = 1500;

/** Why a pane has no picture, shown under «НЕТ СИГНАЛА». */
function noSignalReason(video: VideoStats): string {
  switch (video.state) {
    case "off":
      return "Поток не подключён";
    case "connecting":
      return "Подключение…";
    case "playing":
      return "Ожидание кадров…";
    case "error":
      return video.message ? video.message[0].toUpperCase() + video.message.slice(1) : "Ошибка потока";
  }
}

const NO_RING: (RingNode | null)[] = [];

const VideoPane = memo(function VideoPane({ camera, label, jog, streaming, restartKey, video, onVideoStats, onCanvas, onThermalSpots, onThermal, hidden, alone, onView, range, sight, bosCapture, guides, onGuides, platformLabel, platformTesting, onPlatformTest, ring, onRing, overlay }: {
  camera: CameraConfig;
  /** The other camera's picture laid over this pane (the thermal one over CAM 01, or the reverse), or null. */
  overlay: {
    config: ThermalOverlayConfig;
    label: string;
    canvases: MutableRefObject<Record<CameraConfig["id"], HTMLCanvasElement | null>>;
    source: CameraConfig;
    sourceSize: { width: number; height: number };
    alignment: { scale: number | null; error: AxisError | null };
    onWipe: (fraction: number) => void;
  } | null;
  /** The settings of the right-button ring, built only while this pane's ring is in use, else null. */
  ring: (RingNode | null)[] | null;
  /** The ring of this pane starts (a right press) or is gone. */
  onRing: (id: CameraConfig["id"], active: boolean) => void;
  /** Name of the pan/tilt platform, for the D-pad titles. */
  platformLabel: string;
  /** The platform's self-test is running. */
  platformTesting: boolean;
  onPlatformTest: () => void;
  /** Guide lines drawn over this pane's picture, or null. */
  guides: GuideConfig | null;
  onGuides: (lines: GuideLine[]) => void;
  /** Changing it captures a new BOS reference (thermal pane in schlieren mode). */
  bosCapture: number;
  /** Distance shown on the crosshair, or null. */
  range: RangeDisplay | null;
  /** Rangefinder sight replacing the reticles (with the distance built in), or null. */
  sight: { sight: RangeSightConfig; offset: { x: number; y: number }; display: RangeDisplay | null } | null;
  /** Not shown (the other camera has the whole stage); the stream keeps running. */
  hidden: boolean;
  /** The only pane shown: its corner button brings the other camera back instead of hiding this one. */
  alone: boolean;
  onView: (view: VideoView) => void;
  label: string;
  jog: JogControl;
  streaming: boolean;
  restartKey: number;
  video: VideoStats;
  onVideoStats: (id: CameraConfig["id"], stats: VideoStats) => void;
  onCanvas: (id: CameraConfig["id"], canvas: HTMLCanvasElement | null) => void;
  onThermalSpots: (id: CameraConfig["id"], spots: ThermalSpot[]) => void;
  onThermal: (id: CameraConfig["id"], readings: ThermalReadings | null) => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const rightMouseDown = useRef(false);
  const indicatorTimer = useRef<number | null>(null);
  const [lensIndicator, setLensIndicator] = useState("");
  const indicate = useCallback((message: string, durationMs = 700) => {
    setLensIndicator(message);
    if (indicatorTimer.current !== null) window.clearTimeout(indicatorTimer.current);
    indicatorTimer.current = window.setTimeout(() => setLensIndicator(""), durationMs);
  }, []);
  // CAM 02 is the thermal camera: palettes and temperatures belong to it.
  const thermal = camera.id === "camera2";
  // Where the picture is in the pane: needed only to crop it (CAM 01) or to lay guide lines over it.
  const crop = cropOf(camera);
  const cropped = isCropped(crop);
  const paneSize = usePaneSize(paneRef, !hidden && (cropped || guides !== null || overlay !== null));
  const layout = useMemo(
    () => (paneSize && video.width && video.height ? frameLayout(paneSize, { width: video.width, height: video.height }, crop) : null),
    [paneSize, video.width, video.height, crop],
  );
  const cropPlacement = useMemo(() => (cropped && layout ? { canvas: layout.canvas, clip: cropClip(crop) } : null), [cropped, layout, crop]);
  // The right-button ring: settings at the cursor, picked by a click or by the direction of a drag.
  const sayRing = useCallback((text: string) => indicate(text.toUpperCase(), 1600), [indicate]);
  const ringActive = useCallback((active: boolean) => onRing(camera.id, active), [onRing, camera.id]);
  const radial = useRadialMenu(paneRef, ring ?? NO_RING, sayRing, ringActive);
  // The ring of the other pane took over: this one closes.
  const ringShown = ring !== null;
  const closeRing = radial.close;
  useEffect(() => {
    if (!ringShown) closeRing();
  }, [ringShown, closeRing]);
  const radialWheel = radial.wheel;

  const onBos = useCallback((event: BosEvent) => {
    if (event.kind === "capturing") indicate("BOS · СНИМАЮ ФОН…", 4000);
    else if (event.kind === "ready") indicate("BOS · ФОН СНЯТ", 1500);
    else indicate(`BOS · ${event.message}`, 5000);
  }, [indicate]);

  // Native listener: React registers wheel as passive, so preventDefault (no page zoom) needs this.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    // Touchpads and smooth-scrolling wheels send small deltas: they add up to one step per notch.
    let smallDeltas = 0;
    const show = (message: string) => indicate(message);
    const onWheel = (event: WheelEvent) => {
      // The D-pad and the ring (its items and knob turn values) keep their own wheel.
      if ((event.target as HTMLElement).closest(".video-dpad, .radial")) return;
      event.preventDefault();
      if (event.deltaY === 0) return;
      // A notch is one event of ≥ NOTCH_DELTA px (or in lines/pages): exactly one step.
      if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || Math.abs(event.deltaY) >= NOTCH_DELTA) {
        smallDeltas = 0;
      } else {
        smallDeltas += event.deltaY;
        if (Math.abs(smallDeltas) < NOTCH_PIXELS) return;
        smallDeltas = 0;
      }
      const direction = event.deltaY < 0 ? 1 : -1;
      const mode = rightMouseDown.current ? "focus" : "zoom";
      radialWheel();
      show(mode === "zoom" ? `ZOOM ${direction > 0 ? "+" : "−"}` : `FOCUS ${direction > 0 ? "FAR" : "NEAR"}`);
      lensStep(cameraRef.current, mode, direction, (error) => show(lensErrorText(cameraRef.current, error)));
    };
    pane.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      pane.removeEventListener("wheel", onWheel);
      if (indicatorTimer.current !== null) window.clearTimeout(indicatorTimer.current);
    };
  }, [indicate, radialWheel]);

  return (
    <div
      ref={paneRef}
      className={`video-pane ${hidden ? "hidden" : ""} ${radial.menu ? "ring-open" : ""}`}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.button !== 2) return;
        rightMouseDown.current = true;
        radial.down(event);
      }}
      onPointerMove={radial.move}
      onPointerUp={(event) => {
        if (event.button !== 2) return;
        rightMouseDown.current = false;
        radial.up(event);
      }}
      onPointerCancel={() => {
        rightMouseDown.current = false;
        radial.close();
      }}
      onPointerLeave={() => { rightMouseDown.current = false; }}
    >
      <VideoSurface
        camera={camera}
        active={streaming}
        restartKey={restartKey}
        onStats={onVideoStats}
        onCanvas={onCanvas}
        palette={thermal ? camera.thermal.palette : "camera"}
        bos={thermal && camera.thermal.bos.enabled ? camera.thermal.bos : null}
        bosCapture={bosCapture}
        onBos={onBos}
        crop={cropPlacement}
      />
      {video.live && overlay && layout && paneSize && video.width && video.height && (
        <PictureOverlay
          label={overlay.label}
          canvases={overlay.canvases}
          source={overlay.source}
          sourceSize={overlay.sourceSize}
          frame={layout.canvas}
          k={layout.scale}
          baseSize={{ width: video.width, height: video.height }}
          baseReticles={camera.reticles}
          overlay={overlay.config}
          alignment={overlay.alignment}
          paneWidth={paneSize.width}
          onWipe={overlay.onWipe}
        />
      )}
      {video.live && guides && layout && <GuideLayer guides={guides} box={layout.view} onChange={onGuides} />}
      {video.live && !sight && <ReticleLayer reticles={camera.reticles} />}
      {video.live && !sight && range && <RangeReadout display={range} reticles={camera.reticles} />}
      {video.live && sight && <RangeSight sight={sight.sight} offset={sight.offset} display={sight.display} />}
      {video.live && thermal && (
        <ThermalLayer
          camera={camera}
          frameWidth={video.width}
          frameHeight={video.height}
          paneRef={paneRef}
          onSpotsChange={(spots) => onThermalSpots(camera.id, spots)}
          onReadings={onThermal}
          indicate={(message) => indicate(message, 2500)}
        />
      )}
      {camera.osd && (
        <div className="camera-osd"><strong>{label}</strong><span className="fps">{video.fps !== null ? Math.round(video.fps) : "—"} FPS</span><span>{isGige(camera) ? "GigE" : "ONVIF —"}</span></div>
      )}
      <i className="dpad-curtain" />
      <div className="video-dpad">
        <DpadRing
          jog={jog}
          label={platformLabel}
          extras={
            <>
              <button type="button" onClick={jog.home} aria-label={`${platformLabel}: домой`} title={`Домой: ${platformLabel} едет в исходную позицию (Система → Поворотка) · стоп или Esc прерывают`}>
                <House />
              </button>
              <button type="button" onClick={onPlatformTest} disabled={platformTesting} aria-label={`${platformLabel}: самодиагностика`} title={`Самодиагностика ${platformLabel}: обе оси, флаги ошибок; результат идёт в протокол`}>
                <Stethoscope className={platformTesting ? "busy" : ""} />
              </button>
            </>
          }
        />
      </div>
      {lensIndicator && <div className="lens-indicator">{lensIndicator}</div>}
      {radial.menu && ring && <RadialMenu menu={radial.menu} root={ring} title={label} onPick={radial.pick} onBack={radial.back} onClose={radial.close} onMove={radial.moveTo} />}
      <button
        type="button"
        className="pane-view"
        onClick={() => onView(alone ? "both" : camera.id === "camera1" ? "camera2" : "camera1")}
        title={alone ? "Показать обе камеры" : `Скрыть ${label}: вторая камера займёт всё окно`}
        aria-label={alone ? "Показать обе камеры" : `Скрыть ${label}`}
      >
        {alone ? <Columns2 /> : <X />}
      </button>
      {!video.live && (
        <div className={`no-signal ${video.state}`}>
          <strong>НЕТ СИГНАЛА</strong>
          <span title={video.message || undefined}>{noSignalReason(video)}</span>
          <code>{label} · {isGige(camera) ? `GigE Vision ${camera.ip}` : camera.streamAuto ? `RTSP ${camera.ip} · путь по ONVIF` : `RTSP ${camera.ip}:${camera.rtspPort}${camera.streamPath}`}</code>
        </div>
      )}
    </div>
  );
});

/** Thermal overlays as shown: a camera without temperatures has no measuring points. */
const shownThermal = (camera: CameraConfig) => (isGige(camera) ? { ...camera.thermal, spots: camera.thermal.spots.map((spot) => ({ ...spot, enabled: false })) } : camera.thermal);

/** Full installation name next to the app name; click to edit in place. */
function ProductTitle({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const commit = () => {
    onChange(draft.trim().slice(0, MAX_TITLE_LENGTH));
    setEditing(false);
  };
  if (editing) {
    return (
      <input
        className="product-title-input"
        value={draft}
        maxLength={MAX_TITLE_LENGTH}
        autoFocus
        spellCheck={false}
        placeholder="Полное наименование изделия"
        aria-label="Полное наименование изделия"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
          if (event.key === "Escape") setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      className={`product-title ${value ? "" : "empty"}`}
      onClick={() => {
        setDraft(value);
        setEditing(true);
      }}
      type="button"
      title={value ? `${value} · нажмите, чтобы изменить` : "Задать полное наименование изделия"}
    >
      <span>{value || "Полное наименование изделия"}</span>
      <Pencil />
    </button>
  );
}

function alignmentLabel(view: AlignmentView): string {
  switch (view.state) {
    case "off":
      return "СВЕДЕНИЕ ВЫКЛ";
    case "noPicture":
      return "СВЕДЕНИЕ · НУЖНЫ ОБЕ КАРТИНКИ";
    case "searching":
      return "СВЕДЕНИЕ · ПОИСК СОВПАДЕНИЯ";
    case "noMatch":
      return "КАРТИНКИ НЕ СОВПАДАЮТ";
    case "measuring":
      return view.error ? `СВЕДЕНИЕ · ${signed(view.error.dx)} / ${signed(view.error.dy)}` : "СВЕДЕНИЕ · ИЗМЕРЕНИЕ";
    case "aligned":
      return "СВЕДЕНО";
  }
}

function alignmentHint(config: AppConfig, view: AlignmentView): string {
  const { tolerancePx, stableMs, minScore } = config.alignment;
  const base = `Картинки ${moduleName(config, "camera1")} и ${moduleName(config, "camera2")} накладываются по границам предметов; сведено, когда точка прицела ${moduleName(config, "camera2")} в картинке ${moduleName(config, "camera1")} ближе ${tolerancePx} px к её прицелу в течение ${stableMs} мс.`;
  switch (view.state) {
    case "noMatch":
      return `${base} Совпадения нет${view.score !== null ? ` (лучшее ${view.score.toFixed(2)} при пороге ${minScore})` : ""}: нужны чёткие границы, видимые обеими камерами, и приблизительно совпадающие поля зрения.`;
    case "noPicture":
      return `${base} Нужны обе камеры в окне и живое видео.`;
    default:
      return base;
  }
}

function StatusBar({ config, modules, probes, video, alignment, rocking, notice, rangefinder }: {
  config: AppConfig;
  rangefinder: RangefinderStatus;
  modules: ModuleView[];
  probes: Record<string, ProbeResult>;
  video: Record<CameraConfig["id"], VideoStats>;
  alignment: AlignmentView;
  rocking: RockingEvent | null;
  notice: Notice | null;
}) {
  const chips = modules.filter((module) => !module.hidden && module.id !== "camera1" && module.id !== "camera2");
  const camera = (id: "camera1" | "camera2", label: string, tone: string) => {
    const stats = video[id];
    const playing = stats.state === "playing";
    const title = playing ? stats.message || "Видеопоток идёт" : stats.message || probes[id]?.error || (stats.state === "connecting" ? "Подключение к потоку" : "Видеопоток не подключён");
    return (
      <div className={`cam-status ${tone}`} title={title}>
        <i className={playing || probes[id]?.connected ? "on" : ""} />
        <b>{label}</b>
        <span className="fps">{playing && stats.fps !== null ? Math.round(stats.fps) : "—"} FPS</span>
        <span className="resolution">{playing && stats.width ? `${stats.width}×${stats.height}` : "—"}</span>
      </div>
    );
  };
  return (
    <footer className="status-bar">
      {camera("camera1", moduleName(config, "camera1"), "blue")}
      {camera("camera2", moduleName(config, "camera2"), "amber")}
      <div className="metrics">
        {["PAN", "TILT"].map((label) => (
          <div className="metric" key={label} title="Живая телеметрия ещё не подключена"><span>{label}</span><strong>—</strong></div>
        ))}
        <div
          className="metric range"
          title={rangefinder.reading
            ? `${describeCode(mainTarget(rangefinder.reading)?.code ?? 0)} · ${new Date(rangefinder.reading.at).toLocaleTimeString("ru-RU")}`
            : rangefinder.connected === false ? `${moduleName(config, "rangefinder")}: нет связи · ${rangefinder.message}` : "Замеров ещё не было · R — замер"}
        >
          <span>RANGE</span>
          <strong className={rangeLabel(rangefinder.reading)?.stale ? "stale" : ""}>{rangefinder.reading ? formatMetres(mainTarget(rangefinder.reading)?.distance) : "—"}</strong>
        </div>
        <div className="metric delta" title={`Где точка прицела ${moduleName(config, "camera2")} лежит в картинке ${moduleName(config, "camera1")} относительно её прицела, px видео ${moduleName(config, "camera1")}`}>
          <span>ΔX/ΔY</span>
          <strong>{alignment.error ? `${signed(alignment.error.dx)} / ${signed(alignment.error.dy)}` : "—"}</strong>
        </div>
      </div>
      <div className="module-chips">
        {chips.map((module) => {
          const probe = probes[module.id];
          return (
            <span key={module.id} className={`chip-status ${probe?.connected ? "on" : probe ? "off" : ""}`} title={`${module.ip}:${module.port}${probe?.error ? ` — ${probe.error}` : ""}`}>
              <i />{module.name}
            </span>
          );
        })}
        {rocking?.state === "running" && <span className="chip-status rocking"><i />КАЧКА {rocking.cycle}/{rocking.cycles}</span>}
      </div>
      <div className={`notice ${notice?.tone ?? ""}`} title={notice?.text}>{notice?.text}</div>
      <div
        className={`align-state ${config.alignment.enabled ? "on" : ""} ${alignment.state === "aligned" ? "aligned" : ""}`}
        title={alignmentHint(config, alignment)}
      >
        <Crosshair />
        {alignmentLabel(alignment)}
      </div>
    </footer>
  );
}

export default function App() {
  const [config, setConfig] = useState<AppConfig>(createDefaultConfig);
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [systemOpen, setSystemOpen] = useState(false);
  const [systemTab, setSystemTab] = useState<SystemTab>("platform");
  const [probes, setProbes] = useState<Record<string, ProbeResult>>({});
  const [probing, setProbing] = useState(false);
  const [split, setSplit] = useState(50);
  const [swapped, setSwapped] = useState(false);
  const [rocking, setRocking] = useState<RockingEvent | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [testLog, setTestLog] = useState<Record<string, TestRecord>>({});
  const [reportAt, setReportAt] = useState(() => new Date());
  const [video, setVideo] = useState<Record<CameraConfig["id"], VideoStats>>({ camera1: OFF_STATS, camera2: OFF_STATS });
  // Operator override of «Автоподключение» for this session; unset follows the config.
  const [streamOverride, setStreamOverride] = useState<Partial<Record<CameraConfig["id"], boolean>>>({});
  const [restartKeys, setRestartKeys] = useState<Record<CameraConfig["id"], number>>({ camera1: 0, camera2: 0 });
  /** Cameras found in the network (null until the first search ends). */
  const [found, setFound] = useState<FoundCamera[] | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const discovery = useRef<Promise<FoundCamera[]> | null>(null);
  const lastReplaceSearch = useRef<Record<CameraConfig["id"], number>>({ camera1: 0, camera2: 0 });
  const [recordingActive, setRecordingActive] = useState(false);
  /** When the auto-stop timer ends the recording (epoch ms), or null for a manual stop. */
  const [recordingEndsAt, setRecordingEndsAt] = useState<number | null>(null);
  const [recordingFiles, setRecordingFiles] = useState<Partial<Record<CameraConfig["id"], RecordingEvent>>>({});
  const stageRef = useRef<HTMLDivElement>(null);
  const noticeTimer = useRef<number | null>(null);
  const probeInFlight = useRef(false);
  const configRef = useRef(config);
  configRef.current = config;

  const notify = useCallback<Notify>((text, tone = "info") => {
    setNotice({ text, tone });
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), NOTICE_MS);
  }, []);

  useEffect(() => {
    let alive = true;
    loadConfig()
      .then(({ config: loaded, recoveredFrom }) => {
        if (!alive) return;
        setConfig(loaded);
        setSavedSnapshot(JSON.stringify(loaded));
        if (recoveredFrom) notify(`Конфигурация была повреждена — копия: ${recoveredFrom}; загружены значения по умолчанию`, "error");
      })
      .catch((error) => notify(`Конфигурация не загружена: ${String(error)}`, "error"));
    return () => {
      alive = false;
    };
  }, [notify]);

  const modules = useMemo(() => listModules(config), [config]);
  const targetsKey = JSON.stringify(modules.filter((module) => !module.hidden).map(({ id, ip, port }) => [id, ip, port]));

  const mergeProbes = useCallback((results: ProbeResult[]) => {
    setProbes((current) => ({ ...current, ...Object.fromEntries(results.map((result) => [result.id, result])) }));
  }, []);

  const runProbe = useCallback(async (manual: boolean) => {
    if (probeInFlight.current) return;
    probeInFlight.current = true;
    if (manual) setProbing(true);
    try {
      const targets = (JSON.parse(targetsKey) as [string, string, number][]).map(([id, ip, port]) => ({ id, ip, port }));
      const results = await probeModules(targets);
      setProbes(Object.fromEntries(results.map((result) => [result.id, result])));
      if (manual) notify(`Опрос: на связи ${results.filter((result) => result.connected).length} из ${results.length}`);
    } catch (error) {
      if (manual) notify(`Опрос не выполнен: ${String(error)}`, "error");
    } finally {
      probeInFlight.current = false;
      if (manual) setProbing(false);
    }
  }, [targetsKey, notify]);

  // Live link status; the first probe after an address edit waits for typing to settle.
  useEffect(() => {
    const first = window.setTimeout(() => void runProbe(false), 600);
    const timer = window.setInterval(() => {
      if (!document.hidden) void runProbe(false);
    }, PROBE_INTERVAL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [runProbe]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onRockingState((event) => {
      setRocking(event);
      if (event.state === "failed") notify(`Качка прервана: ${event.message ?? "ошибка связи"}`, "error");
      if (event.state === "completed") notify(event.message ? `Качка завершена, стоп не доставлен: ${event.message}` : "Качка завершена", event.message ? "error" : "info");
    })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [notify]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onRecordingState((event) => {
      setRecordingFiles((current) => ({ ...current, [event.cameraId]: event }));
      if (event.state === "error") notify(`Запись ${moduleName(configRef.current, event.cameraId)}: ${event.message ?? "ошибка"}`, "error");
    })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [notify]);

  const splitRecorder = useRef<SplitRecorder | null>(null);
  const [splitStatus, setSplitStatus] = useState<SplitStatus | null>(null);
  const swappedRef = useRef(false);

  const recordingControl = useMemo(() => {
    const stopAll = async () => {
      await Promise.allSettled([stopRecording(), splitRecorder.current?.stop()]);
      splitRecorder.current = null;
      setRecordingActive(false);
      setRecordingEndsAt(null);
    };
    return {
      active: recordingActive,
      files: recordingFiles,
      split: splitStatus,
      video,
      start: () => {
        const current = configRef.current;
        const { layout } = current.recording;
        const run = async () => {
          let directory = current.recording.directory;
          if (layout !== "split") directory = await startRecording(current);
          if (layout !== "separate") {
            // Reticles are read live, so an adjustment during recording shows up in the file too.
            const source = (id: CameraConfig["id"]): SplitSource | null => {
              const canvas = document.querySelector<HTMLCanvasElement>(`canvas.video-canvas[data-camera="${id}"]`);
              const latest = configRef.current;
              const camera = latest.cameras.find((item) => item.id === id);
              const thermalCamera = camera && id === "camera2" ? camera : null;
              const filter = thermalCamera ? paletteFilter(thermalCamera.thermal.palette) : null;
              const bosCanvas = thermalCamera?.thermal.bos.enabled ? document.querySelector<HTMLCanvasElement>(`canvas.bos-canvas[data-camera="${id}"]`) : null;
              const bos = thermalCamera && bosCanvas ? { canvas: bosCanvas, opacity: thermalCamera.thermal.bos.opacity } : null;
              const thermal = thermalCamera && latest.recording.splitThermal ? { config: shownThermal(thermalCamera), readings: thermalReadingsRef.current[id] } : null;
              const overlay = latest.rangefinder.overlay;
              const shown = latest.recording.splitReticles && (overlay === "both" || overlay === id);
              const display = shown ? rangeDisplay(rangefinderRef.current, latest.rangefinder, rangingRef.current) : null;
              const sightConfig = latest.rangefinder.sight;
              const sight = shown && camera && sightConfig.enabled && !latest.alignment.enabled ? { sight: sightConfig, offset: sightConfig.offsets[id], display } : null;
              const range = display && camera && !sight ? { display, ...rangeAnchor(camera.reticles) } : null;
              const guides = latest.recording.splitReticles && guidesOn(latest.guides, id) ? latest.guides : null;
              return canvas && camera
                ? { canvas, filter, bos, thermal, range, sight, guides, crop: cropOf(camera), flipX: camera.flipX, flipY: camera.flipY, reticles: latest.recording.splitReticles && !sight ? camera.reticles : null }
                : null;
            };
            // Same order as on screen: after a swap CAM 02 is on the left.
            const recorder = new SplitRecorder(
              () => (swappedRef.current ? [source("camera2"), source("camera1")] : [source("camera1"), source("camera2")]),
              {
                directory,
                title: current.productTitle,
                camera1Name: moduleName(current, swappedRef.current ? "camera2" : "camera1"),
                camera2Name: moduleName(current, swappedRef.current ? "camera1" : "camera2"),
                utcOffsetMinutes: -new Date().getTimezoneOffset(),
              },
              current.recording.segmentMinutes,
              (status) => {
                setSplitStatus(status);
                if (status.state === "error") notify(`Сплит-запись: ${status.message ?? "ошибка"}`, "error");
              },
            );
            splitRecorder.current = recorder;
            directory = await recorder.start();
          }
          return directory;
        };
        setRecordingFiles({});
        setSplitStatus(null);
        run()
          .then((directory) => {
            // Without a chosen directory the native side picked «Videos/MKIS100TEST»: remember it.
            setConfig((latest) => (latest.recording.directory === directory ? latest : { ...latest, recording: { ...latest.recording, directory } }));
            setRecordingActive(true);
            const minutes = current.recording.stopAfterMinutes;
            setRecordingEndsAt(minutes > 0 ? Date.now() + minutes * 60_000 : null);
            notify(`Запись начата в ${directory}`);
          })
          .catch(async (error) => {
            await stopAll();
            notify(`Запись не начата: ${String(error)}`, "error");
          });
      },
      stop: () => {
        stopAll()
          .then(() => notify("Запись остановлена"))
          .catch((error) => notify(`Запись не остановлена: ${String(error)}`, "error"));
      },
      endsAt: recordingEndsAt,
    };
  }, [recordingActive, recordingFiles, splitStatus, video, notify, recordingEndsAt]);

  // Auto-stop timer: ends the recording at the time chosen when it started.
  const stopRecordingRef = useRef(recordingControl.stop);
  stopRecordingRef.current = recordingControl.stop;
  useEffect(() => {
    if (!recordingActive || recordingEndsAt === null) return;
    const timer = window.setTimeout(() => {
      notify("Таймер записи истёк");
      stopRecordingRef.current();
    }, Math.max(0, recordingEndsAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [recordingActive, recordingEndsAt, notify]);

  const platformLabel = moduleName(config, "platform");
  const platformTarget = useMemo(
    () => ({ ip: config.platformIp, port: config.platformPort, label: platformLabel }),
    [config.platformIp, config.platformPort, platformLabel],
  );
  // Rangefinder: one live state for the reticles, the status bar and its panel; results arrive as events.
  const [rangefinder, setRangefinder] = useState<RangefinderStatus>(INITIAL_RANGEFINDER);
  const rangefinderRef = useRef(rangefinder);
  rangefinderRef.current = rangefinder;
  /** When a single range was asked for and its reply has not arrived yet: the crosshair shows «ranging». */
  const [rangingAt, setRangingAt] = useState<number | null>(null);
  const rangingRef = useRef(rangingAt);
  rangingRef.current = rangingAt;
  // Switching the rangefinder off stops only connecting at start; ranging after a D-pad move has its
  // own switch, and whatever the operator asks for still works and shows on the crosshair.
  const sendTargetMode = useCallback((automatic: boolean) => {
    const { rangefinderIp: ip, rangefinderPort: port, rangefinder: settings, hiddenModules } = configRef.current;
    if ((automatic && hiddenModules.includes("rangefinder")) || !inTauri()) return;
    rangefinderTargetMode(ip, port, settings.targetMode).catch((error) => setRangefinder((current) => ({ ...current, connected: false, message: String(error) })));
  }, []);
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    void onRangefinder((event) => {
      switch (event.kind) {
        case "target":
          setRangefinder((current) => addTarget(current, event.target, event.continuous));
          setRangingAt(null);
          break;
        case "fault":
          setRangefinder((current) => addFaults(current, event.faults));
          break;
        case "continuous":
          setRangefinder((current) => ({ ...current, continuous: event.on }));
          notify(`${moduleName(configRef.current, "rangefinder")} · ${event.on ? "непрерывный замер" : "непрерывный замер остановлен"} · ${event.reason}`);
          break;
        case "link":
          setRangefinder((current) => ({ ...current, connected: event.connected, message: event.message, continuous: event.connected && current.continuous }));
          // A module that was power-cycled is set up again as soon as the link is back.
          if (event.connected) sendTargetMode(false);
          break;
      }
    }).then((stop) => {
      if (alive) unlisten = stop;
      else stop();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [notify, sendTargetMode]);
  const rangeOnce = useCallback(() => {
    const { rangefinderIp: ip, rangefinderPort: port } = configRef.current;
    if (rangefinderRef.current.continuous) return;
    setRangingAt(Date.now());
    rangefinderMeasure(ip, port).catch((error) => {
      setRangingAt(null);
      notify(`${moduleName(configRef.current, "rangefinder")}: ${String(error)}`, "error");
    });
  }, [notify]);
  const rangeContinuous = useCallback((on: boolean) => {
    const { rangefinderIp: ip, rangefinderPort: port, rangefinder: settings } = configRef.current;
    rangefinderContinuous(ip, port, on, settings.frequencyHz, settings.continuousSeconds).catch((error) => notify(`${moduleName(configRef.current, "rangefinder")}: ${String(error)}`, "error"));
  }, [notify]);
  /** Changing it captures a new BOS reference on the thermal pane. */
  const [bosCapture, setBosCapture] = useState(0);
  const bosTimer = useRef<number | null>(null);
  /**
   * A platform or lens move leaves the captured BOS reference behind: capture a new one once the
   * picture has settled. A running reference follows by itself.
   */
  const recaptureBos = useCallback((delayMs: number) => {
    const bos = configRef.current.cameras.find((camera) => camera.id === "camera2")?.thermal.bos;
    if (!bos?.enabled || bos.reference !== "fixed") return;
    if (bosTimer.current !== null) window.clearTimeout(bosTimer.current);
    bosTimer.current = window.setTimeout(() => {
      bosTimer.current = null;
      setBosCapture((count) => count + 1);
    }, delayMs);
  }, []);
  useEffect(() => onLensSettled((id) => {
    if (id === "camera2") recaptureBos(LENS_SETTLE_MS);
  }), [recaptureBos]);
  // A D-pad move the operator ended: range the new aim point once the platform has settled.
  const settleTimer = useRef<number | null>(null);
  const onJogReleased = useCallback(() => {
    recaptureBos(SETTLE_MS);
    if (!configRef.current.rangefinder.rangeAfterJog) return;
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = null;
      rangeOnce();
    }, SETTLE_MS);
  }, [rangeOnce, recaptureBos]);
  const jog = useJog(platformTarget, config.jog, notify, onJogReleased);
  /** СТОП and Esc: the platform, a rocking profile and continuous ranging. */
  const emergencyStop = useCallback(() => {
    jog.stopNow();
    if (rangefinderRef.current.continuous) rangeContinuous(false);
  }, [jog, rangeContinuous]);

  // Writes go one after another and each writes the configuration as it is when its turn comes, so the
  // last write is always the latest state.
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const writeConfig = useCallback(() => {
    const write = saveChain.current.then(async () => {
      const current = configRef.current;
      await persistConfig(current);
      setSavedSnapshot(JSON.stringify(current));
    });
    saveChain.current = write.catch(() => undefined);
    return write;
  }, []);

  const saveAll = useCallback(async () => {
    try {
      await writeConfig();
      notify("Конфигурация сохранена");
    } catch (error) {
      notify(`Конфигурация не сохранена: ${String(error)}`, "error");
    }
  }, [notify, writeConfig]);

  // Settings save themselves: AUTOSAVE_MS after the last change. A failure is reported once, not on every change.
  const autosaveError = useRef<string | null>(null);
  useEffect(() => {
    if (savedSnapshot === null || JSON.stringify(config) === savedSnapshot) return;
    const timer = window.setTimeout(() => {
      writeConfig()
        .then(() => {
          autosaveError.current = null;
        })
        .catch((error) => {
          const message = String(error);
          if (autosaveError.current !== message) notify(`Конфигурация не сохранена: ${message}`, "error");
          autosaveError.current = message;
        });
    }, AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [config, savedSnapshot, notify, writeConfig]);

  /** Guide lines are shared by both panes. */
  const setGuideLines = useCallback((lines: GuideLine[]) => {
    setConfig((current) => ({ ...current, guides: { ...current.guides, lines } }));
  }, []);
  /** A new line of the axis where the picture has the most room; shows the lines if they were hidden. */
  const addGuideLine = useCallback((axis: GuideAxis) => {
    const lines = addGuide(configRef.current.guides.lines, axis);
    if (!lines) return notify(`Линий уже ${MAX_GUIDES}: двойной щелчок по линии убирает её`, "error");
    setConfig((current) => ({ ...current, guides: { ...current.guides, enabled: true, lines } }));
  }, [notify]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.repeat) emergencyStop();
      // R (the physical key, any keyboard layout): one range measurement, unless the operator is typing.
      const typing = event.target instanceof HTMLElement && (event.target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName));
      if (event.code === "KeyR" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !typing) {
        event.preventDefault();
        rangeOnce();
      }
      // B: a new BOS reference while the thermal pane is in schlieren mode.
      const bosOn = configRef.current.cameras.some((camera) => camera.id === "camera2" && camera.thermal.bos.enabled);
      if (event.code === "KeyB" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !typing && bosOn) {
        event.preventDefault();
        setBosCapture((count) => count + 1);
      }
      // H / V: a new horizontal / vertical guide line; G: guide lines shown or hidden.
      const plain = !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && !typing;
      if (plain && (event.code === "KeyH" || event.code === "KeyV")) {
        event.preventDefault();
        addGuideLine(event.code === "KeyH" ? "h" : "v");
      }
      // T: the picture overlay shown or hidden; Shift+T: laid the other way round (and shown).
      if (plain && event.code === "KeyT") {
        event.preventDefault();
        setConfig((current) => ({
          ...current,
          overlay: event.shiftKey
            ? { ...current.overlay, enabled: true, target: current.overlay.target === "camera1" ? "camera2" : "camera1" }
            : { ...current.overlay, enabled: !current.overlay.enabled },
        }));
      }
      if (plain && event.code === "KeyG") {
        event.preventDefault();
        setConfig((current) => ({ ...current, guides: { ...current.guides, enabled: !current.guides.enabled } }));
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void saveAll();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [emergencyStop, rangeOnce, saveAll, addGuideLine]);

  const patchCamera = useCallback((id: CameraConfig["id"], patch: Partial<CameraConfig>) => {
    setConfig((current) => ({ ...current, cameras: current.cameras.map((camera) => (camera.id === id ? { ...camera, ...patch } : camera)) as [CameraConfig, CameraConfig] }));
  }, []);

  /** One search at a time: callers arriving meanwhile share its result. */
  const discover = useCallback((): Promise<FoundCamera[]> => {
    if (discovery.current) return discovery.current;
    setDiscovering(true);
    const search = discoverCameras()
      .then((list) => {
        setFound(list);
        return list;
      })
      .finally(() => {
        discovery.current = null;
        setDiscovering(false);
      });
    discovery.current = search;
    return search;
  }, []);

  /** Puts a found camera into a slot; the autosave writes it. */
  const adoptCamera = useCallback(async (id: CameraConfig["id"], camera: FoundCamera) => {
    if (camera.source === "unknown") return;
    if (camera.source !== "rtsp") return patchCamera(id, { source: camera.source, ip: camera.ip });
    // The fallback path belonged to the previous camera; the new one names its own over ONVIF.
    patchCamera(id, { source: "rtsp", ip: camera.ip, onvifPort: camera.port, streamAuto: true, streamPath: "" });
  }, [patchCamera]);

  /**
   * A camera that stopped answering is replaced by the one new camera of its kind in the network, so a
   * different thermal camera fitted to the stand connects by itself. Anything ambiguous is left to
   * the operator: several candidates, a camera in another subnet, an address that still answers.
   */
  const findReplacement = useCallback(async (id: CameraConfig["id"]) => {
    const current = configRef.current;
    const camera = current.cameras.find((item) => item.id === id);
    const other = current.cameras.find((item) => item.id !== id);
    if (!camera || !other) return;
    const label = moduleName(current, id);
    const list = await discover().catch(() => null);
    // Still there: the error is the password, the path or the stream, not the address.
    if (!list || list.some((item) => item.ip === camera.ip)) return;
    // Cameras with discovery switched off do not answer it: an address that accepts connections stays.
    const [reach] = await probeModules([{ id, ip: camera.ip, port: controlPort(camera) }]).catch(() => []);
    if (reach?.connected) return;
    const candidates = list.filter((item) => item.source === camera.source && !item.otherSubnet && item.ip !== other.ip);
    if (candidates.length === 1) {
      const [next] = candidates;
      notify(`${label}: ${camera.ip} не отвечает — подключаю найденную камеру ${next.ip} (${next.hardware || next.name || next.ip})`);
      await adoptCamera(id, next);
    } else if (candidates.length > 1) {
      notify(`${label}: ${camera.ip} не отвечает, найдено камер: ${candidates.length} — выберите нужную в настройках ${label}`, "error");
    } else {
      const far = list.find((item) => item.source === camera.source && item.otherSubnet);
      if (far) notify(`${label}: камера ${far.ip} найдена в другой подсети — задайте ей адрес из сети этого ПК`, "error");
    }
  }, [adoptCamera, discover, notify]);

  const onVideoStats = useCallback((id: CameraConfig["id"], stats: VideoStats) => {
    setVideo((current) => ({ ...current, [id]: stats }));
  }, []);

  /** Last temperatures from each camera, shown on the video and in its drawer. */
  const [thermalReadings, setThermalReadings] = useState<Record<CameraConfig["id"], ThermalReadings | null>>({ camera1: null, camera2: null });
  const thermalReadingsRef = useRef(thermalReadings);
  thermalReadingsRef.current = thermalReadings;
  const onThermal = useCallback((id: CameraConfig["id"], readings: ThermalReadings | null) => {
    setThermalReadings((current) => ({ ...current, [id]: readings }));
  }, []);
  const setView = useCallback((view: VideoView) => setConfig((current) => ({ ...current, view })), []);
  const onThermalSpots = useCallback((id: CameraConfig["id"], spots: ThermalSpot[]) => {
    setConfig((current) => ({ ...current, cameras: current.cameras.map((camera) => (camera.id === id ? { ...camera, thermal: { ...camera.thermal, spots } } : camera)) as [CameraConfig, CameraConfig] }));
  }, []);

  // First search as soon as the stored config is in, so the camera drawers can offer it right away.
  const loaded = savedSnapshot !== null;
  // The chosen target mode is sent at start (this also opens the link and identifies the module) and on change.
  const rangefinderHidden = config.hiddenModules.includes("rangefinder");
  useEffect(() => {
    if (loaded && !rangefinderHidden) sendTargetMode(true);
  }, [loaded, rangefinderHidden, config.rangefinderIp, config.rangefinderPort, config.rangefinder.targetMode, sendTargetMode]);
  useEffect(() => {
    if (loaded) void discover().catch(() => undefined);
  }, [loaded, discover]);

  // A stream in error looks for a replacement camera, at most every REPLACE_SEARCH_MS per camera.
  useEffect(() => {
    for (const camera of config.cameras) {
      const stats = video[camera.id];
      const active = loaded && (streamOverride[camera.id] ?? camera.autoConnect);
      // A rejected password means the camera is there: another address would not help.
      if (!active || stats.state !== "error" || stats.message.includes("пароль")) continue;
      const now = Date.now();
      if (now - lastReplaceSearch.current[camera.id] < REPLACE_SEARCH_MS) continue;
      lastReplaceSearch.current[camera.id] = now;
      void findReplacement(camera.id);
    }
  }, [config.cameras, video, loaded, streamOverride, findReplacement]);

  // Alignment lays the pictures of the two cameras over each other: it reads the frames from their canvases.
  const canvases = useRef<Record<CameraConfig["id"], HTMLCanvasElement | null>>({ camera1: null, camera2: null });
  const onCanvas = useCallback((id: CameraConfig["id"], canvas: HTMLCanvasElement | null) => {
    canvases.current[id] = canvas;
  }, []);
  const onAligned = useCallback(() => {
    if (configRef.current.alignment.sound) beep();
  }, []);
  const alignment = useAlignment({ config, canvases, live: { camera1: video.camera1.live, camera2: video.camera2.live }, onAligned });
  const restartStream = useCallback((id: CameraConfig["id"]) => {
    setRestartKeys((current) => ({ ...current, [id]: current[id] + 1 }));
  }, []);
  const videoRef = useRef(video);
  videoRef.current = video;
  const setOverlayWipe = useCallback((wipe: number) => setConfig((current) => ({ ...current, overlay: { ...current.overlay, wipe } })), []);
  // The right-button ring: one pane at a time has it; its settings tree is built only for that pane.
  const [ringCamera, setRingCamera] = useState<CameraConfig["id"] | null>(null);
  const onRing = useCallback((id: CameraConfig["id"], active: boolean) => {
    setRingCamera((current) => (active ? id : current === id ? null : current));
  }, []);

  const recordTests = useCallback((records: TestRecord[]) => {
    setTestLog((current) => ({ ...current, ...Object.fromEntries(records.map((record) => [testKey(record.moduleId, record.kind), record])) }));
  }, []);

  /** Self-test of the platform from the D-pad: recorded in the protocol like the one on the «Тесты» tab. */
  const [platformTesting, setPlatformTesting] = useState(false);
  const platformTest = useCallback(() => {
    const { platformIp, platformPort } = configRef.current;
    const label = moduleName(configRef.current, "platform");
    setPlatformTesting(true);
    notify(`${label} · самодиагностика…`);
    runPlatformSelfTest(platformIp, platformPort)
      .then((replies) => {
        const record = selfTestRecord(replies);
        recordTests([record]);
        notify(`${label} · самодиагностика: ${record.detail}`, record.ok ? "info" : "error");
      })
      .catch((error) => {
        recordTests([{ moduleId: "platform", kind: "selftest", ok: false, detail: `ошибка связи · ${String(error)}`, at: new Date().toISOString() }]);
        notify(`${label} · самодиагностика: ${String(error)}`, "error");
      })
      .finally(() => setPlatformTesting(false));
  }, [notify, recordTests]);

  const reportModel = useMemo(() => buildReport(config, modules, testLog, reportAt, version, !inTauri()), [config, modules, testLog, reportAt]);

  // The protocol page is always rendered for print media; stamp it, name the file, open the print dialog.
  const printReport = useCallback(async () => {
    const now = new Date();
    flushSync(() => setReportAt(now));
    const previousTitle = document.title;
    const restoreTitle = () => { document.title = previousTitle; };
    document.title = `Протокол проверки MKIS100TEST ${reportFileStamp(now)}`;
    window.addEventListener("afterprint", restoreTitle, { once: true });
    window.setTimeout(restoreTitle, 60_000);
    try {
      await printPage();
      notify("Протокол открыт в диалоге печати — выберите «Сохранить как PDF»");
    } catch (error) {
      restoreTitle();
      notify(`Печать недоступна: ${String(error)}`, "error");
    }
  }, [notify]);

  // Linked reticles: an edit in either drawer lands in both panes.
  const setReticles = useCallback((id: CameraConfig["id"], reticles: ReticleConfig[]) => {
    setConfig((current) => ({
      ...current,
      cameras: current.cameras.map((camera) => (current.reticlesLinked || camera.id === id ? { ...camera, reticles } : camera)) as [CameraConfig, CameraConfig],
    }));
  }, []);

  const linkReticles = useCallback((id: CameraConfig["id"], linked: boolean) => {
    const current = configRef.current;
    const source = current.cameras.find((camera) => camera.id === id)?.reticles ?? [];
    setConfig((latest) => ({
      ...latest,
      reticlesLinked: linked,
      cameras: linked ? (latest.cameras.map((camera) => ({ ...camera, reticles: source })) as [CameraConfig, CameraConfig]) : latest.cameras,
    }));
    notify(linked ? `Прицелы ${moduleName(current, id)} применены к обоим окнам` : "Прицелы снова настраиваются для каждого окна отдельно");
  }, [notify]);

  const probeOne = (id: string) => {
    const module = modules.find((item) => item.id === id);
    if (!module) return;
    probeModules([{ id, ip: module.ip, port: module.port }])
      .then((results) => {
        mergeProbes(results);
        const result = results[0];
        if (result?.connected) notify(`${module.name} · связь${result.latencyMs !== null ? ` ${result.latencyMs} мс` : ""}`);
        else notify(`${module.name} · нет связи: ${result?.error ?? "—"}`, "error");
      })
      .catch((error) => notify(`${module.name} · ${String(error)}`, "error"));
  };

  // During a drag only a CSS variable changes; React re-renders once, on release.
  const beginSplitDrag = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const stage = stageRef.current;
    if (event.button !== 0 || !stage) return;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const bounds = stage.getBoundingClientRect();
    let latest = split;
    const move = (moveEvent: PointerEvent) => {
      latest = Math.max(0, Math.min(100, ((moveEvent.clientX - bounds.left) / bounds.width) * 100));
      stage.style.setProperty("--split", `${Math.max(4, Math.min(96, latest))}%`);
      // Near an edge the squeezed pane says it will be hidden on release.
      stage.dataset.collapse = latest < COLLAPSE_PERCENT ? "left" : latest > 100 - COLLAPSE_PERCENT ? "right" : "";
    };
    const end = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      delete stage.dataset.collapse;
      if (latest < COLLAPSE_PERCENT || latest > 100 - COLLAPSE_PERCENT) {
        // Dragged to an edge: the squeezed camera is hidden and the other one takes the stage; the
        // divider waits in the middle for when both are shown again.
        const squeezedLeft = latest < COLLAPSE_PERCENT;
        const kept = squeezedLeft === swappedRef.current ? "camera1" : "camera2";
        stage.style.setProperty("--split", "50%");
        setSplit(50);
        setView(kept);
        return;
      }
      latest = Math.max(24, Math.min(76, latest));
      stage.style.setProperty("--split", `${latest}%`);
      setSplit(latest);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  const [camera1, camera2] = config.cameras;
  const label1 = moduleName(config, "camera1");
  const label2 = moduleName(config, "camera2");
  swappedRef.current = swapped;
  const left = swapped ? camera2 : camera1;
  const right = swapped ? camera1 : camera2;
  const dirty = savedSnapshot !== null && JSON.stringify(config) !== savedSnapshot;
  // Streams open only once the stored config is loaded, so defaults never hit a camera first.
  const streaming = (camera: CameraConfig) => savedSnapshot !== null && (streamOverride[camera.id] ?? camera.autoConnect);
  const rangeText = rangeDisplay(rangefinder, config.rangefinder, rangingAt);
  const rangeShownOn = (camera: CameraConfig) => config.rangefinder.overlay === "both" || config.rangefinder.overlay === camera.id;
  const rangeFor = (camera: CameraConfig) => (rangeShownOn(camera) ? rangeText : null);
  // The rangefinder sight replaces the reticles where the distance is shown; alignment needs the reticles back.
  const sightOn = config.rangefinder.sight.enabled && !config.alignment.enabled;
  const sightFor = (camera: CameraConfig) =>
    sightOn && rangeShownOn(camera) ? { sight: config.rangefinder.sight, offset: config.rangefinder.sight.offsets[camera.id], display: rangeText } : null;
  // The other camera's picture over the chosen pane, once that camera delivers frames.
  const overlayFor = (camera: CameraConfig) => {
    if (!config.overlay.enabled || camera.id !== config.overlay.target) return null;
    const sourceId = camera.id === "camera1" ? "camera2" : "camera1";
    const source = config.cameras.find((item) => item.id === sourceId);
    const stats = video[sourceId];
    return source && stats.live && stats.width && stats.height
      ? {
          config: config.overlay,
          label: sourceId === "camera1" ? label1 : label2,
          canvases,
          source,
          sourceSize: { width: stats.width, height: stats.height },
          alignment: { scale: alignment.scale, error: alignment.error },
          onWipe: setOverlayWipe,
        }
      : null;
  };
  const ringFor = (camera: CameraConfig) => {
    const other = camera.id === "camera1" ? "camera2" : "camera1";
    const size = (id: CameraConfig["id"]) => (video[id].live && video[id].width && video[id].height ? { width: video[id].width as number, height: video[id].height as number } : null);
    const separate = config.recording.layout !== "split";
    const splitWanted = config.recording.layout !== "separate";
    const bothPlaying = video.camera1.state === "playing" && video.camera2.state === "playing";
    const notReady = separate && !config.recording.camera1 && !config.recording.camera2 ? "Не выбрана ни одна камера" : splitWanted && !bothPlaying ? "Для сплита нужны обе камеры" : null;
    return buildRing({
      camera,
      config,
      setConfig,
      names: { camera1: label1, camera2: label2, platform: platformLabel, rangefinder: moduleName(config, "rangefinder") },
      patchCamera: (patch) => patchCamera(camera.id, patch),
      setReticles: (reticles) => setReticles(camera.id, reticles),
      linkReticles: (linked) => linkReticles(camera.id, linked),
      lens: (mode, direction) => {
        lensStep(camera, mode, direction, (error) => notify(lensErrorText(camera, error), "error"));
        return mode === "zoom" ? `ZOOM ${direction > 0 ? "+" : "−"}` : `FOCUS ${direction > 0 ? "FAR" : "NEAR"}`;
      },
      frames: { own: size(camera.id), other: size(other) },
      streaming: streaming(camera),
      setStreaming: (on) => setStreamOverride((current) => ({ ...current, [camera.id]: on })),
      restart: () => restartStream(camera.id),
      setView,
      swap: () => setSwapped((value) => !value),
      openDrawer: () => {
        setSystemOpen(false);
        setDrawer(camera.id);
      },
      openSystem: (tab) => {
        setDrawer(null);
        openSystem(tab);
      },
      addGuide: addGuideLine,
      captureBos: () => setBosCapture((count) => count + 1),
      alignment,
      rangefinder: { continuous: rangefinder.continuous, once: rangeOnce, setContinuous: rangeContinuous },
      recording: { active: recordingControl.active, start: recordingControl.start, stop: recordingControl.stop, notReady },
      jog,
      platform: {
        testing: platformTesting,
        test: platformTest,
        rocking,
        start: (index) => {
          const profile = config.profiles[index];
          const error = profile ? profileError(profile) : "Нет такого профиля";
          if (!profile || error) return notify(error ?? "Нет такого профиля", "error");
          startRockingProfile(config.platformIp, config.platformPort, profile)
            .then(() => notify(`Качка · ${profile.name}`))
            .catch((reason) => notify(`Качка не запущена: ${String(reason)}`, "error"));
        },
        stop: () => {
          stopRockingProfile(config.platformIp, config.platformPort)
            .then(() => notify("Качка остановлена, оси получили стоп"))
            .catch((reason) => notify(`Стоп не доставлен: ${String(reason)}`, "error"));
        },
      },
    });
  };
  const pane = (camera: CameraConfig) => (
    // Keyed, so swapping the panes moves them instead of reopening both streams.
    <VideoPane
      key={camera.id}
      camera={camera}
      label={camera.id === "camera1" ? label1 : label2}
      ring={ringCamera === camera.id ? ringFor(camera) : null}
      onRing={onRing}
      overlay={overlayFor(camera)}
      jog={jog}
      streaming={streaming(camera)}
      restartKey={restartKeys[camera.id]}
      video={video[camera.id]}
      onVideoStats={onVideoStats}
      onCanvas={onCanvas}
      onThermalSpots={onThermalSpots}
      onThermal={onThermal}
      hidden={config.view !== "both" && config.view !== camera.id}
      alone={config.view === camera.id}
      onView={setView}
      range={rangeFor(camera)}
      sight={sightFor(camera)}
      bosCapture={camera.id === "camera2" ? bosCapture : 0}
      guides={guidesOn(config.guides, camera.id) ? config.guides : null}
      onGuides={setGuideLines}
      platformLabel={platformLabel}
      platformTesting={platformTesting}
      onPlatformTest={platformTest}
    />
  );
  const drawerStream = (camera: CameraConfig) => ({
    video: video[camera.id],
    otherVideo: video[camera.id === "camera1" ? "camera2" : "camera1"],
    streaming: streaming(camera),
    onStreamingChange: (on: boolean) => setStreamOverride((current) => ({ ...current, [camera.id]: on })),
    onRestartStream: () => restartStream(camera.id),
    found,
    discovering,
    onDiscover: () => void discover().catch((error) => notify(`Поиск камер: ${String(error)}`, "error")),
    onPick: (item: FoundCamera) => void adoptCamera(camera.id, item),
    otherIp: config.cameras.find((item) => item.id !== camera.id)?.ip ?? "",
    thermal: thermalReadings[camera.id],
    onBosCapture: () => setBosCapture((count) => count + 1),
  });
  const toggleDrawer = (id: Exclude<Drawer, null>) => setDrawer((current) => (current === id ? null : id));
  // Settings toggles, drawers and the view switch follow the panes: after a swap the camera shown on
  // the left has its settings on the left. Accents stay with the cameras (CAM 01 blue, CAM 02 amber).
  const labelOf = (camera: CameraConfig) => (camera.id === "camera1" ? label1 : label2);
  const accentOf = (camera: CameraConfig) => (camera.id === "camera1" ? "blue" : "amber");
  const camToggle = (camera: CameraConfig, side: "left" | "right") => (
    <button className={`cam-toggle ${accentOf(camera)} ${drawer === camera.id ? "active" : ""}`} onClick={() => toggleDrawer(camera.id)} type="button" title={`Настройки ${labelOf(camera)}`}>
      {side === "left" ? <><SlidersHorizontal /> {labelOf(camera)}</> : <>{labelOf(camera)} <SlidersHorizontal /></>}
    </button>
  );
  const viewButton = (camera: CameraConfig) => (
    <button className={`${accentOf(camera)} ${config.view === camera.id ? "active" : ""}`} onClick={() => setView(camera.id)} type="button" title={`Показывать только ${labelOf(camera)}`}>
      {labelOf(camera)}
    </button>
  );
  const cameraDrawer = (camera: CameraConfig, side: "left" | "right") =>
    drawer === camera.id ? (
      // Keyed, so a swap moves the open drawer to the other side instead of rebuilding it.
      <CameraDrawer
        key={camera.id}
        camera={camera}
        side={side}
        label={labelOf(camera)}
        otherLabel={labelOf(camera.id === "camera1" ? camera2 : camera1)}
        probe={probes[camera.id]}
        {...drawerStream(camera)}
        reticlesLinked={config.reticlesLinked}
        onClose={() => setDrawer(null)}
        onChange={(patch) => patchCamera(camera.id, patch)}
        onReticlesChange={(reticles) => setReticles(camera.id, reticles)}
        onReticlesLinkedChange={(linked) => linkReticles(camera.id, linked)}
        onProbe={() => probeOne(camera.id)}
        notify={notify}
      />
    ) : null;
  const openSystem = (tab: SystemTab) => {
    setSystemTab(tab);
    setSystemOpen(true);
  };

  return (
    <>
    <main className="app-shell">
      <header className="top-bar">
        {camToggle(left, "left")}
        <div className="brand"><Crosshair /><strong>MKIS100TEST</strong></div>
        <ProductTitle value={config.productTitle} onChange={(productTitle) => setConfig((current) => ({ ...current, productTitle }))} />
        {!inTauri() && <span className="mode-badge" title="Команды оборудованию не отправляются">БРАУЗЕРНЫЙ РЕЖИМ</span>}
        <div className="top-spacer" />
        <div className="view-switch" role="group" aria-label="Какие камеры показывать">
          {viewButton(left)}
          <button className={config.view === "both" ? "active" : ""} onClick={() => setView("both")} type="button" title="Показывать обе камеры"><Columns2 /></button>
          {viewButton(right)}
        </div>
        <nav className="top-actions">
          <button
            className={config.rangefinder.sight.enabled ? "active" : ""}
            onClick={() => setConfig((current) => ({ ...current, rangefinder: { ...current.rangefinder, sight: { ...current.rangefinder.sight, enabled: !current.rangefinder.sight.enabled } } }))}
            type="button"
            title="Прицел дальномера с дальностью вместо перекрестий · R — замер · вид и подстройка: Система → Дальномер"
          >
            <Target /> Дальномер
          </button>
          <button
            className={config.guides.enabled ? "active" : ""}
            onClick={() => setConfig((current) => ({ ...current, guides: { ...current.guides, enabled: !current.guides.enabled } }))}
            type="button"
            title={`Линии поверх картинок, одни и те же в обоих окнах · G — показать/скрыть · H / V — новая горизонтальная / вертикальная · линии и обрезка кадра: Система → Сведение${config.guides.lines.length ? "" : " · линий пока нет"}`}
          >
            <Grid3x3 /> Линии
          </button>
          <button
            className={`${config.alignment.enabled ? "active" : ""} ${alignment.state === "aligned" ? "aligned" : ""}`}
            onClick={() => setConfig((current) => ({ ...current, alignment: { ...current.alignment, enabled: !current.alignment.enabled } }))}
            type="button"
            title="Сведение осей по совмещению картинок · настройки: Система → Сведение"
          >
            <AlignCenter /> Сведение
          </button>
          <button className={`${systemOpen && systemTab === "record" ? "active" : ""} ${recordingActive ? "recording" : ""}`} onClick={() => openSystem("record")} type="button" title={recordingActive ? "Идёт запись" : "Настройки записи"}>
            <CircleDot /> {recordingActive ? "REC" : "Запись"}{recordingActive && recordingEndsAt !== null && <Countdown endsAt={recordingEndsAt} />}
          </button>
          <button className={systemOpen ? "active" : ""} onClick={() => setSystemOpen((open) => !open)} type="button" title="Модули, поворотка, тесты, запись">
            <PanelTopOpen /> Система
          </button>
          <button className={`save ${dirty ? "dirty" : ""}`} onClick={() => void saveAll()} type="button" title={dirty ? "Изменения сохраняются…" : "Настройки сохраняются сами · Ctrl+S — сохранить сейчас"}>
            <Save />
            {dirty && <i />}
          </button>
          <button className="estop" onClick={emergencyStop} type="button" title={`Остановить ${platformLabel}, качку и непрерывный замер дальномера · Esc`}>
            <Square /> СТОП
          </button>
        </nav>
        {camToggle(right, "right")}
      </header>

      {systemOpen && (
        <SystemDrawer
          tab={systemTab}
          setTab={setSystemTab}
          config={config}
          setConfig={setConfig}
          modules={modules}
          probes={probes}
          probing={probing}
          onProbe={() => void runProbe(true)}
          onProbeResults={mergeProbes}
          testLog={testLog}
          onTestRecords={recordTests}
          onReport={() => void printReport()}
          jog={jog}
          rocking={rocking}
          recording={recordingControl}
          rangefinder={rangefinder}
          alignment={alignment}
          video={video}
          onRange={rangeOnce}
          onRangeContinuous={rangeContinuous}
          notify={notify}
          onClose={() => setSystemOpen(false)}
        />
      )}

      <div className="workbench">
        {[
          cameraDrawer(left, "left"),
          // Keyed and in a list with the drawers, so opening, closing or moving a drawer never
          // rebuilds the stage (that would reopen both streams).
          <div key="stage" className={`video-stage ${config.view !== "both" ? "single" : ""} ${alignment.state === "aligned" ? "aligned" : ""}`} ref={stageRef} style={{ "--split": `${split}%` } as CSSProperties}>
            {pane(left)}
            <div className="split">
              <button className="split-grip" onPointerDown={beginSplitDrag} onDoubleClick={() => setSplit(50)} type="button" title="Перетащите · до края — скрыть камеру · двойной клик — поровну">
                <GripVertical />
              </button>
              <button className="split-swap" onClick={() => setSwapped((value) => !value)} type="button" title="Поменять камеры местами (вместе с их настройками)">
                <ArrowLeftRight />
              </button>
            </div>
            {pane(right)}
          </div>,
          cameraDrawer(right, "right"),
        ]}
      </div>

      <StatusBar config={config} modules={modules} probes={probes} video={video} alignment={alignment} rocking={rocking} notice={notice} rangefinder={rangefinder} />
    </main>
    <PrintReport model={reportModel} />
    <PaletteFilters />
    </>
  );
}
