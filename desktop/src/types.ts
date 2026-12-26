export type DeviceKind = "camera" | "platform" | "rangefinder" | "relay" | "tcp";

/** A device the operator added in the summary; built-in devices are derived from AppConfig fields. */
export interface DeviceModule {
  id: string;
  name: string;
  kind: DeviceKind;
  ip: string;
  port: number;
  protocol: string;
}

export interface ModuleView extends DeviceModule {
  builtin: boolean;
  hidden: boolean;
}

/** How a camera is connected: ONVIF/RTSP, or GigE Vision (a Hikrobot machine-vision camera, the UCE1212 thermal core). */
export type CameraSource = "rtsp" | "hikrobot" | "uce1212";

/** A camera that answered the search: ONVIF or GigE Vision. */
export interface FoundCamera {
  /** `unknown`: a GigE Vision camera of a make this app cannot show. */
  source: CameraSource | "unknown";
  ip: string;
  /** ONVIF (HTTP) port, or the control port of a GigE Vision camera. */
  port: number;
  name: string;
  hardware: string;
  /** Outside every subnet of this PC: it cannot be connected to until readdressed. */
  otherSubnet: boolean;
}

export interface ProbeTarget {
  id: string;
  ip: string;
  port: number;
}

export interface ProbeResult {
  id: string;
  connected: boolean;
  latencyMs: number | null;
  error: string | null;
}

export type ReticleStyle =
  | "circleCross"
  | "cross"
  | "crossGap"
  | "crossDot"
  | "duplex"
  | "tee"
  | "circle"
  | "dot"
  | "brackets";

export interface ReticleConfig {
  enabled: boolean;
  style: ReticleStyle;
  color: string;
  opacity: number;
  /** Horizontal extent, px. */
  width: number;
  /** Vertical extent, px. */
  height: number;
  thickness: number;
  /** Empty radius around the centre, px. */
  gap: number;
  /** Circle radius, dot radius or bracket arm length, px. */
  radius: number;
  offsetX: number;
  offsetY: number;
  /** Dark halo that keeps the reticle visible on bright (white-hot) scenes. */
  outline: boolean;
}

export type PaletteId = "camera" | "whiteHot" | "blackHot" | "ironbow" | "rainbow" | "rainbowHc" | "arctic" | "iceFire" | "redHot";

/** A measuring point placed by the operator; position in fractions of the video frame (0…1). */
export interface ThermalSpot {
  enabled: boolean;
  x: number;
  y: number;
}

/** How to read the numbers of the camera API: as it labels them, or as °C / °F regardless. */
export type ThermalUnit = "camera" | "celsius" | "fahrenheit";

/** What the schlieren picture shows: the background shift (its size or one component) or the plain change. */
export type BosView = "magnitude" | "horizontal" | "vertical" | "difference";
/** Reference picture of the background: captured once (classic BOS) or a running average of the last seconds. */
export type BosReference = "fixed" | "running";

/** Background-oriented schlieren: the thermal picture compared with a reference picture of the background. */
export interface BosConfig {
  enabled: boolean;
  view: BosView;
  reference: BosReference;
  /** Full scale of the palette is 1/gain px of shift (`difference`: 32/gain brightness levels). */
  gain: number;
  /** Half-size of the square window the shift is solved over, px. */
  window: number;
  /** Frames averaged into the current picture against noise. */
  average: number;
  /** Opacity of the schlieren picture over the thermal one, 0.1…1. */
  opacity: number;
}

export interface ThermalConfig {
  /** False-colour palette applied to the camera picture; `camera` shows it as the camera sends it. */
  palette: PaletteId;
  /** Palette scale over the picture, labelled with the hottest and coldest temperature of the frame. */
  colorBar: boolean;
  /** Exactly three measuring points. */
  spots: ThermalSpot[];
  /** Marker following the hottest point of the frame. */
  hotSpot: boolean;
  /** Marker following the coldest point of the frame. */
  coldSpot: boolean;
  unit: ThermalUnit;
  bos: BosConfig;
}

/** Measuring parameters the thermal camera keeps; `null` where the camera has no such field. */
export interface MeasureParams {
  emissivity: number | null;
  /** Metres. */
  distance: number | null;
  reflectedTemperature: number | null;
  atmosphericTemperature: number | null;
  transmissivity: number | null;
  /** Percent. */
  humidity: number | null;
}

/** Last temperatures (°C) reported by the camera; `null` where nothing was measured. */
export interface ThermalReadings {
  /** One entry per spot slot. */
  spots: (number | null)[];
  hot: { x: number; y: number; value: number | null } | null;
  cold: { x: number; y: number; value: number | null } | null;
  error: string | null;
}

/** Part of the frame shown, centred: fractions of the width and height kept (0.1…1; 1 = nothing cut off). */
export interface CropConfig {
  width: number;
  height: number;
}

export type GuideAxis = "h" | "v";

/** A guide line across the picture; `at` is a fraction of the picture as shown (0 top/left … 1 bottom/right). */
export interface GuideLine {
  axis: GuideAxis;
  at: number;
}

/**
 * Horizontal and vertical lines laid over the pictures at the same places in both panes, so the operator sees
 * whether objects take the same part of the optical picture (its zoom and crop) as of the thermal one.
 */
export interface GuideConfig {
  enabled: boolean;
  /** Panes the lines are drawn on. */
  panes: "both" | "camera1" | "camera2";
  color: string;
  opacity: number;
  lines: GuideLine[];
}

/**
 * One camera's picture laid over the other's, scaled by the fields of view, so the operator sees directly whether the
 * two pictures coincide: the thermal picture (CAM 02) over the optical one (CAM 01), or the other way round.
 */
export interface ThermalOverlayConfig {
  enabled: boolean;
  /** The pane the other camera's picture lies over: camera1 shows the thermal picture over CAM 01, camera2 the reverse. */
  target: "camera1" | "camera2";
  /** blend: see-through by `opacity`; wipe: thermal right of a movable line; difference: what differs stays bright. */
  mode: "blend" | "wipe" | "difference";
  /** axes: the thermal axis on the optical one (their distance shows); match: where the alignment found the pictures meet. */
  anchor: "axes" | "match";
  opacity: number;
  /** Optical video px per thermal video px, used while the alignment has not measured it (either direction). */
  scale: number;
  /** Position of the «шторка» line, fraction of the pane width. */
  wipe: number;
}

export interface HikrobotSettings {
  /** The camera chooses the exposure itself; otherwise `exposureUs`. */
  exposureAuto: boolean;
  exposureUs: number;
  gainAuto: boolean;
  gainDb: number;
  fps: number;
  /** 2×2 pixels into one: a quarter of the traffic, four times the light. */
  binning: boolean;
}

/** What the camera itself reports (`hikrobot_status`). */
export interface HikrobotStatus {
  model: string;
  serial: string;
  version: string;
  width: number;
  height: number;
  exposureUs: number;
  exposureMaxUs: number;
  gainDb: number;
  gainMaxDb: number;
  /** Frame rate reachable with the present settings. */
  fps: number;
  packetSize: number;
}

/** Settings of the UCE1212 thermal core; must match `CoreSetting` in gige.rs. */
export type CoreSetting = "palette" | "tone" | "zoom" | "brightness" | "contrast" | "noiseReduction" | "detail" | "freeze" | "shutter" | "shutterCalibration" | "sceneCalibration" | "calibrationInterval" | "save";

export interface CoreStatus {
  /** Temperature of the detector itself, not of the scene. */
  detectorCelsius: number;
  firmware: string;
  machineId: number;
  calibrationMinutes: number;
  adaptiveCompensation: boolean;
}

export interface CameraConfig {
  id: "camera1" | "camera2";
  name: string;
  source: CameraSource;
  /** Used with `source: "hikrobot"`. */
  hikrobot: HikrobotSettings;
  ip: string;
  onvifPort: number;
  rtspPort: number;
  /** Ask the camera for its stream address over ONVIF (`GetStreamUri`) before every connection. */
  streamAuto: boolean;
  /** RTSP path after host:port, e.g. `/media/video1`: used as given without `streamAuto`, as the fallback with it. */
  streamPath: string;
  username: string;
  profile: string;
  autoConnect: boolean;
  osd: boolean;
  /** Mirror the picture left ↔ right (on screen, in the split recording and for measuring). */
  flipX: boolean;
  /** Mirror the picture top ↔ bottom; with `flipX` it is a 180° turn. */
  flipY: boolean;
  /** Centred crop of the picture on screen and in the split recording (used by the optical camera only). */
  crop: CropConfig;
  /** One zoom step (wheel notch or button press), percent of the zoom range. */
  zoomStepPercent: number;
  /** One focus step, percent of the focus range. */
  focusStepPercent: number;
  reticles: ReticleConfig[];
  /** Thermal imaging: palette, measuring points and frame extremes (used by the thermal camera). */
  thermal: ThermalConfig;
}

export interface RockingProfile {
  id: number;
  name: string;
  panMin: number;
  panMax: number;
  tiltMin: number;
  tiltMax: number;
  panSpeed: number;
  tiltSpeed: number;
  cycles: number;
  pauseSeconds: number;
  smoothMotion: boolean;
}

export interface JogConfig {
  /** Swap the D-pad directions of an axis when the platform is mounted the other way round. */
  invertPan: boolean;
  invertTilt: boolean;
  panSpeed: number;
  tiltSpeed: number;
  /** «Домой»: the position both axes go to (signed degrees, as in the rocking profiles). */
  homePan: number;
  homeTilt: number;
}

export interface RecordingConfig {
  camera1: boolean;
  camera2: boolean;
  directory: string;
  format: "mkv" | "mp4";
  /** separate: one pass-through MP4 per camera; split: both side by side in one re-encoded file. */
  layout: "separate" | "split" | "both";
  /** Burn the reticles into the split recording. */
  splitReticles: boolean;
  /** Burn the thermal overlay (measuring points, extremes, palette scale) into the split recording. */
  splitThermal: boolean;
  /** Stop recording automatically after this many minutes; 0 = until stopped by hand. */
  stopAfterMinutes: number;
  segmentMinutes: number;
  includeMetadata: boolean;
  includeEncryptedSecrets: boolean;
}

export interface ReportConfig {
  serialNumber: string;
  operator: string;
}

export type TestKind = "tcp" | "selftest";

/** One executed check; the PDF protocol is built only from these records. */
export interface TestRecord {
  moduleId: string;
  kind: TestKind;
  ok: boolean;
  detail: string;
  /** ISO timestamp of the check. */
  at: string;
}

/**
 * Alignment of the optical axis of CAM 01 with the thermal axis of CAM 02 by laying the two pictures over each
 * other: the thermal picture is searched in the optical one by its edges (src/registration.ts).
 */
export interface AlignmentConfig {
  enabled: boolean;
  /** The axes count as aligned when the thermal axis point lies within this many CAM 01 video pixels of its reticle. */
  tolerancePx: number;
  /** … and stays there this long. */
  stableMs: number;
  /** Correlation of the two edge maps below which the pictures are taken as not matching (0…1). */
  minScore: number;
  /** Optical pixels per thermal pixel searched; depends on the zoom of CAM 01. */
  scaleMin: number;
  scaleMax: number;
  /** A short beep when the pictures come together. */
  sound: boolean;
}

export type RangefinderTargetMode = "first" | "last" | "multi";
/** Where the distance is shown next to the reticle. */
export type RangeOverlay = "both" | "camera1" | "camera2" | "off";

/** Rangefinder sights: mil-dot tactical, ACOG-like chevron, LRF ranging box, holographic collimator. */
export type RangeSightStyle = "tactical" | "chevron" | "box" | "collimator";

export interface RangeSightConfig {
  /** Replaces the camera reticles on the panes that show the distance (not during alignment). */
  enabled: boolean;
  style: RangeSightStyle;
  color: string;
  /** Percent of the drawn size. */
  scale: number;
  /** Percent; the collimator glows. */
  brightness: number;
  /** Laser aiming point relative to each pane centre, CSS px (boresight of the rangefinder to the camera). */
  offsets: Record<"camera1" | "camera2", { x: number; y: number }>;
}

export interface RangefinderConfig {
  /** Which target the module reports: the first (nearest), the last (farthest) or up to three. */
  targetMode: RangefinderTargetMode;
  /** Continuous ranging rate, 1–10 Hz. */
  frequencyHz: number;
  /** Continuous ranging stops by itself after this many seconds (laser life). */
  continuousSeconds: number;
  overlay: RangeOverlay;
  /** Range once when a D-pad move ends, after the platform has settled. */
  rangeAfterJog: boolean;
  sight: RangeSightConfig;
}

/** One target of a range result; `code` 0 single, 1 a nearer target exists, 2 a farther one, 3 both, 4 out of range. */
export interface RangeTarget {
  index: number;
  code: number;
  /** Metres; null when out of range. */
  distance: number | null;
}

/** One measurement: every target the module reported for it. */
export interface RangeReading {
  targets: RangeTarget[];
  /** Epoch ms. */
  at: number;
  continuous: boolean;
  faults: string[];
}

export interface RangefinderInfo {
  serial: string;
  fpga: string;
  mcu: string;
  hardware: string;
  pulsesTotal: number | null;
  pulsesSincePowerOn: number | null;
  gateMin: number | null;
  gateMax: number | null;
}

export interface RangefinderSelfTest {
  ok: boolean;
  echo: number;
  powerOk: boolean;
  faults: string[];
  raw: string;
}

export type RangefinderEvent =
  | { kind: "target"; target: RangeTarget; continuous: boolean }
  | { kind: "fault"; flags: number; faults: string[] }
  | { kind: "continuous"; on: boolean; reason: string }
  | { kind: "link"; connected: boolean; message: string };

/** Live rangefinder state in the window. */
export interface RangefinderStatus {
  /** null until the first contact. */
  connected: boolean | null;
  message: string;
  continuous: boolean;
  reading: RangeReading | null;
  /** Newest first. */
  history: RangeReading[];
}

/** Protection flags of one relay channel. */
export interface RelayChannelFlags {
  /** Normally closed. */
  nc: boolean;
  /** Reverse-voltage control. */
  vpol: boolean;
  /** Supply-voltage control. */
  vrange: boolean;
  /** Temperature control. */
  temp: boolean;
}

/** Temperature zones: as a setting, where the output may be on; as a status, where the channel's temperature is. */
export interface RelayZones {
  normal: boolean;
  overheat: boolean;
  overcool: boolean;
}

/** Thresholds as the board keeps them: the value that switches the output off and the one that switches it on again. */
export interface RelayHysteresis {
  off: number;
  on: number;
}

/** What the operator can set on the board (the BtWorks «Settings» tab); three entries per list, channel 1 first. */
export interface RelaySettings {
  channels: RelayChannelFlags[];
  zones: RelayZones[];
  /** Reverse-voltage threshold, V. */
  vpolOffV: number;
  /** Nominal supply voltage, V. */
  vrangeV: number;
  /** Deviation from nominal that switches off / on again, %. */
  voltageOffPercent: number;
  voltageOnPercent: number;
  /** °C. */
  overheat: RelayHysteresis[];
  overcool: RelayHysteresis[];
}

export interface RelayChannelStatus {
  on: boolean;
  error: boolean;
  /** The temperature check of this output failed. */
  tempError: boolean;
}

export interface RelayStatus {
  channels: RelayChannelStatus[];
  voltageCheck: boolean;
  voltageError: boolean;
  polarityCheck: boolean;
  polarityError: boolean;
  zones: RelayZones[];
  /** °C. */
  temperature: number;
  /** V. */
  voltage: number;
  word: number;
  zonesWord: number;
}

export interface RelayInfo {
  /** Answer to «firmware type»: the program or the bootloader. */
  typeId: number;
  version: string;
}

export interface RelayWriteResult {
  /** What the board holds after the write. */
  settings: RelaySettings;
  /** Parts the board did not take as written; empty when everything is as written. */
  mismatches: string[];
  echoes: number;
}

/** Which video panes are shown; a hidden camera keeps streaming (recording, measuring). */
export type VideoView = "both" | "camera1" | "camera2";

export interface AppConfig {
  schemaVersion: number;
  view: VideoView;
  /** Full name of the installation shown next to the app name. */
  productTitle: string;
  cameras: [CameraConfig, CameraConfig];
  platformIp: string;
  platformPort: number;
  rangefinderIp: string;
  rangefinderPort: number;
  rangefinder: RangefinderConfig;
  relayIp: string;
  relayPort: number;
  /** Pelco-D address of the relay board (0–255; the 8-bit switch on it). */
  relayAddress: number;
  modules: DeviceModule[];
  hiddenModules: string[];
  /** Operator-chosen names for built-in devices (id → name); missing means the default name. */
  moduleNames: Record<string, string>;
  /** When true, reticle edits in either drawer apply to both video panes. */
  reticlesLinked: boolean;
  jog: JogConfig;
  profiles: RockingProfile[];
  recording: RecordingConfig;
  report: ReportConfig;
  alignment: AlignmentConfig;
  guides: GuideConfig;
  overlay: ThermalOverlayConfig;
}

export interface RockingEvent {
  state: "running" | "completed" | "cancelled" | "failed";
  cycle: number;
  cycles: number;
  message: string | null;
}

export type Notify = (text: string, tone?: "info" | "error") => void;

export type StreamEvent =
  | { kind: "config"; codec: string; codedWidth: number; codedHeight: number; width: number; height: number; description: Uint8Array }
  | { kind: "frame"; key: boolean; timestamp: number; data: Uint8Array }
  | { kind: "state"; state: "connecting" | "playing" | "error"; message: string };

/** Progress of one camera's recording, reported by the native recorder. */
export interface RecordingEvent {
  cameraId: CameraConfig["id"];
  state: "recording" | "stopped" | "error";
  file: string | null;
  bytes: number;
  message: string | null;
}

/** Live state of one video pane; `off` means the stream is not requested. */
export interface VideoStats {
  state: "off" | "connecting" | "playing" | "error";
  fps: number | null;
  width: number | null;
  height: number | null;
  message: string;
  /** Frames skipped since the stream opened (waiting for a key frame after overload or a decoder error). */
  dropped: number;
  /** A decoded frame was drawn recently; otherwise the pane shows «НЕТ СИГНАЛА», never a stale picture. */
  live: boolean;
}
