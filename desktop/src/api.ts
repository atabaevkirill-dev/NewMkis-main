import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { createDefaultConfig, migrateConfig, moduleName } from "./config";
import { isGige, nativeSource } from "./gige";
import type { AppConfig, CameraConfig, CoreSetting, CoreStatus, FoundCamera, HikrobotSettings, HikrobotStatus, MeasureParams, ProbeResult, ProbeTarget, RangeTarget, RangefinderEvent, RangefinderInfo, RangefinderSelfTest, RangefinderTargetMode, RecordingEvent, RelayInfo, RelaySettings, RelayStatus, RelayWriteResult, RockingEvent, RockingProfile, StreamEvent } from "./types";

export type JogDirection = "left" | "right" | "up" | "down" | "upLeft" | "upRight" | "downLeft" | "downRight";

export const inTauri = () => "__TAURI_INTERNALS__" in window;
const BROWSER_MODE = "браузерный режим: оборудование не опрашивается";

let lastSeq = 0;
/** Monotonic across reloads, so the native side can order a stop against in-flight motion requests. */
function nextSeq(): number {
  const now = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  lastSeq = Math.max(lastSeq + 1, now);
  return lastSeq;
}

export async function loadConfig(): Promise<{ config: AppConfig; recoveredFrom: string | null }> {
  if (!inTauri()) {
    try {
      const stored = localStorage.getItem("oncam-config");
      return { config: migrateConfig(stored ? JSON.parse(stored) : null), recoveredFrom: null };
    } catch {
      return { config: createDefaultConfig(), recoveredFrom: null };
    }
  }
  const loaded = await invoke<{ config: unknown; recoveredFrom: string | null }>("get_config");
  return { config: migrateConfig(loaded.config), recoveredFrom: loaded.recoveredFrom };
}

export async function persistConfig(config: AppConfig): Promise<void> {
  if (!inTauri()) {
    localStorage.setItem("oncam-config", JSON.stringify(config));
    return;
  }
  await invoke("save_config", { config });
}

export async function probeModules(targets: ProbeTarget[]): Promise<ProbeResult[]> {
  if (!inTauri()) return targets.map(({ id }) => ({ id, connected: false, latencyMs: null, error: BROWSER_MODE }));
  return invoke<ProbeResult[]>("probe_devices", { targets });
}

// Browser preview keeps passwords in memory only: never in localStorage or sessionStorage.
const browserSecrets = new Map<string, string>();

export async function hasSecret(deviceId: string): Promise<boolean> {
  if (!inTauri()) return browserSecrets.has(deviceId);
  return invoke<boolean>("has_secret", { deviceId });
}

export async function getSecret(deviceId: string): Promise<string> {
  if (!inTauri()) return browserSecrets.get(deviceId) ?? "";
  return invoke<string>("get_secret", { deviceId });
}

/** An empty password removes the stored one. */
export async function setSecret(deviceId: string, password: string): Promise<void> {
  if (!inTauri()) {
    if (password) browserSecrets.set(deviceId, password);
    else browserSecrets.delete(deviceId);
    return;
  }
  await invoke("set_secret", { deviceId, password });
}

export async function chooseRecordingDirectory(): Promise<string | null> {
  if (!inTauri()) return null;
  const selected = await open({ directory: true, multiple: false });
  return typeof selected === "string" ? selected : null;
}

/** Starts a held move; a diagonal drives both axes, each at its own speed. */
export async function platformJog(ip: string, port: number, direction: JogDirection, panSpeed: number, tiltSpeed: number): Promise<string> {
  if (!inTauri()) return `ДЕМО · ${BROWSER_MODE}`;
  return invoke<string>("platform_jog", { ip, port, direction, panSpeed, tiltSpeed, seq: nextSeq() });
}

/** Drives both axes to a position (signed degrees) and leaves them there; any stop cancels the move. */
export async function platformHome(ip: string, port: number, pan: number, tilt: number, panSpeed: number, tiltSpeed: number): Promise<string> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<string>("platform_home", { ip, port, pan, tilt, panSpeed, tiltSpeed, seq: nextSeq() });
}

/** Confirms that the jog button is still held; without it the native watchdog stops the axes. */
export async function platformKeepalive(): Promise<void> {
  if (!inTauri()) return;
  await invoke("platform_jog_keepalive");
}

/** Stops both axes and cancels any running profile or held jog. */
export async function platformStop(ip: string, port: number): Promise<void> {
  if (!inTauri()) return;
  await invoke("platform_stop", { ip, port, seq: nextSeq() });
}

export async function runPlatformSelfTest(ip: string, port: number): Promise<string[]> {
  if (!inTauri()) return [`ДЕМО · ${BROWSER_MODE}`];
  return invoke<string[]>("platform_self_test", { ip, port, seq: nextSeq() });
}

export async function startRockingProfile(ip: string, port: number, profile: RockingProfile): Promise<void> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  await invoke("start_rocking", { ip, port, profile, seq: nextSeq() });
}

export async function stopRockingProfile(ip: string, port: number): Promise<void> {
  if (!inTauri()) return;
  await invoke("stop_rocking", { ip, port, seq: nextSeq() });
}

/** Opens the system print dialog (the report page is laid out for A4; choose «Save as PDF»). */
export async function printPage(): Promise<void> {
  if (inTauri() && (await invoke<boolean>("print_page"))) return;
  window.print();
}

/** `steps` signed lens steps of the camera zoom/focus step each; resolves once the lens has moved. Use `lensStep` from lens.ts. */
export async function cameraLensStep(camera: CameraConfig, mode: "zoom" | "focus", steps: number): Promise<void> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  await invoke("camera_lens_step", {
    cameraId: camera.id, ip: camera.ip, port: camera.onvifPort, username: camera.username, mode, steps, stepPercent: mode === "zoom" ? camera.zoomStepPercent : camera.focusStepPercent,
  });
}

/**
 * Temperatures (°C) of points given as fractions of the frame, read from the camera's radiometric
 * HTTP API (web password from the keychain). After a refused password or a camera without radiometry
 * it fails at once without asking the camera, until `thermalReset`.
 */
export async function thermalMeasure(camera: CameraConfig, points: [number, number][]): Promise<number[]> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<number[]>("thermal_measure", {
    cameraId: camera.id, ip: camera.ip, port: camera.onvifPort, username: camera.username, points, unit: camera.thermal.unit,
  });
}

/** The camera's measuring parameters (emissivity, distance, reflected and air temperature, …). */
export async function thermalParamsGet(camera: CameraConfig): Promise<MeasureParams> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<MeasureParams>("thermal_params_get", { cameraId: camera.id, ip: camera.ip, port: camera.onvifPort, username: camera.username });
}

/** Writes the given parameters into the camera; returns what it holds afterwards. */
export async function thermalParamsSet(camera: CameraConfig, params: Partial<MeasureParams>): Promise<MeasureParams> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<MeasureParams>("thermal_params_set", { cameraId: camera.id, ip: camera.ip, port: camera.onvifPort, username: camera.username, params });
}

/** Lets the next measurement ask the camera again, e.g. after a password was saved. */
export async function thermalReset(cameraId: CameraConfig["id"]): Promise<void> {
  if (!inTauri()) return;
  await invoke("thermal_reset", { cameraId });
}

const STREAM_STATES = ["connecting", "playing", "error"] as const;

/** Decodes the binary messages of `video.rs`; unknown or truncated messages are dropped. */
function parseStreamMessage(buffer: ArrayBuffer): StreamEvent | null {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes[0] === 2 && bytes.length >= 10) {
    return { kind: "frame", key: bytes[1] === 1, timestamp: Number(view.getBigInt64(2, true)), data: bytes.subarray(10) };
  }
  if (bytes[0] === 1 && bytes.length >= 10) {
    const codecEnd = 10 + bytes[9];
    return {
      kind: "config",
      codedWidth: view.getUint16(1, true),
      codedHeight: view.getUint16(3, true),
      width: view.getUint16(5, true),
      height: view.getUint16(7, true),
      codec: new TextDecoder().decode(bytes.subarray(10, codecEnd)),
      description: bytes.slice(codecEnd),
    };
  }
  if (bytes[0] === 3 && bytes.length >= 2 && bytes[1] < STREAM_STATES.length) {
    return { kind: "state", state: STREAM_STATES[bytes[1]], message: new TextDecoder().decode(bytes.subarray(2)) };
  }
  return null;
}

/** ONVIF and GigE Vision cameras answering on every local network, sorted by address (about 2.5 s). */
export async function discoverCameras(): Promise<FoundCamera[]> {
  if (!inTauri()) return [];
  return invoke<FoundCamera[]>("discover_cameras");
}

/**
 * Opens the camera's stream on the native side (RTSP with the password from the keychain there, or GigE
 * Vision encoded to H.264 there) and delivers encoded frames. The returned function stops exactly this stream, even if called early.
 */
export function startCameraStream(camera: CameraConfig, onEvent: (event: StreamEvent) => void): { started: Promise<void>; stop: () => void } {
  if (!inTauri()) return { started: Promise.reject(new Error(BROWSER_MODE)), stop: () => undefined };
  const token = nextSeq();
  const channel = new Channel<ArrayBuffer>((buffer) => {
    const event = parseStreamMessage(buffer);
    if (event) onEvent(event);
  });
  const started = isGige(camera)
    ? invoke<void>("gige_stream_start", { cameraId: camera.id, ip: camera.ip, source: nativeSource(camera), token, channel })
    : invoke<void>("camera_stream_start", {
        cameraId: camera.id, ip: camera.ip, port: camera.rtspPort, onvifPort: camera.onvifPort, auto: camera.streamAuto,
        username: camera.username, path: camera.streamPath, token, channel,
      });
  const stop = () => {
    // Wait for the start to land first, otherwise the stop could arrive before the task exists.
    void started.catch(() => undefined).then(() => invoke("camera_stream_stop", { cameraId: camera.id, token })).catch(() => undefined);
  };
  return { started, stop };
}

/** Exposure, gain and frame rate for the running stream of a Hikrobot camera; `false` when it is not running. */
export async function hikrobotApply(cameraId: CameraConfig["id"], settings: HikrobotSettings): Promise<boolean> {
  if (!inTauri()) return false;
  return invoke<boolean>("hikrobot_apply", { cameraId, settings });
}

/** Reads the camera's present values; works beside the running stream. */
export async function hikrobotStatus(ip: string): Promise<HikrobotStatus> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<HikrobotStatus>("hikrobot_status", { ip });
}

/** One setting of the UCE1212 thermal core; resolves when its Ethernet module has confirmed it. */
export async function uceSet(ip: string, setting: CoreSetting, value: number): Promise<void> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  await invoke("uce_set", { ip, setting, value });
}

export async function uceStatus(ip: string): Promise<CoreStatus> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<CoreStatus>("uce_status", { ip });
}

/**
 * Records the selected cameras' running streams to fragmented MP4 (no transcoding). Files are named
 * «<product title>_<camera name>_<local time>.mp4»; returns the directory actually used.
 */
export async function startRecording(config: AppConfig): Promise<string> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  const { camera1, camera2, directory, segmentMinutes, includeMetadata } = config.recording;
  const settings = {
    camera1, camera2, directory, segmentMinutes, includeMetadata,
    title: config.productTitle,
    camera1Name: moduleName(config, "camera1"),
    camera2Name: moduleName(config, "camera2"),
    utcOffsetMinutes: -new Date().getTimezoneOffset(),
  };
  return invoke<string>("recording_start", { settings });
}

export async function stopRecording(): Promise<void> {
  if (!inTauri()) return;
  await invoke("recording_stop");
}

export async function onRecordingState(handler: (event: RecordingEvent) => void): Promise<UnlistenFn> {
  if (!inTauri()) return () => undefined;
  return listen<RecordingEvent>("recording-state", (event) => handler(event.payload));
}

export async function onRockingState(handler: (event: RockingEvent) => void): Promise<UnlistenFn> {
  if (!inTauri()) return () => undefined;
  return listen<RockingEvent>("rocking-state", (event) => handler(event.payload));
}

/** One range measurement (fires the laser once); the result also arrives as a `rangefinder` event. */
export async function rangefinderMeasure(ip: string, port: number): Promise<RangeTarget[]> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RangeTarget[]>("rangefinder_measure", { ip, port });
}

/** Starts continuous ranging (it stops by itself after `maxSeconds`) or stops it. */
export async function rangefinderContinuous(ip: string, port: number, on: boolean, frequencyHz: number, maxSeconds: number): Promise<void> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  await invoke("rangefinder_continuous", { ip, port, on, frequencyHz, maxSeconds });
}

export async function rangefinderTargetMode(ip: string, port: number, mode: RangefinderTargetMode): Promise<void> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  await invoke("rangefinder_target_mode", { ip, port, mode });
}

/** Writes the given range gate limits (metres) and returns the gate the module holds. */
export async function rangefinderGates(ip: string, port: number, gates: { min?: number; max?: number } = {}): Promise<{ min: number | null; max: number | null }> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke("rangefinder_gates", { ip, port, min: gates.min ?? null, max: gates.max ?? null });
}

/** Built-in test of the module (fires the laser once). */
export async function rangefinderSelfTest(ip: string, port: number): Promise<RangefinderSelfTest> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RangefinderSelfTest>("rangefinder_self_test", { ip, port });
}

/** Serial number, versions, pulse counters and range gate (no laser emission). */
export async function rangefinderInfo(ip: string, port: number): Promise<RangefinderInfo> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RangefinderInfo>("rangefinder_info", { ip, port });
}

export async function onRangefinder(handler: (event: RangefinderEvent) => void): Promise<UnlistenFn> {
  if (!inTauri()) return () => undefined;
  return listen<RangefinderEvent>("rangefinder", (event) => handler(event.payload));
}

/** Where the relay board is: gateway address and the board's Pelco-D address. */
export interface RelayTarget {
  ip: string;
  port: number;
  address: number;
}

export const relayTarget = (config: Pick<AppConfig, "relayIp" | "relayPort" | "relayAddress">): RelayTarget => ({ ip: config.relayIp, port: config.relayPort, address: config.relayAddress });

/** Temperature, voltage, protection status and the three outputs. The gateway serves one client: the link is closed after a few idle seconds. */
export async function relayStatus(target: RelayTarget): Promise<RelayStatus> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RelayStatus>("relay_status", { ...target });
}

/** Switches one output (1–3) and returns the status read back from the board. */
export async function relayChannel(target: RelayTarget, channel: number, on: boolean): Promise<RelayStatus> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RelayStatus>("relay_channel", { ...target, channel, on });
}

export async function relayAllOff(target: RelayTarget): Promise<RelayStatus> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RelayStatus>("relay_all_off", { ...target });
}

export async function relayInfo(target: RelayTarget): Promise<RelayInfo> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RelayInfo>("relay_info", { ...target });
}

/** Gives the gateway port back to other consoles (BtWorks, ProjectorOPU); the next command opens it again. */
export async function relayRelease(): Promise<void> {
  if (!inTauri()) return;
  await invoke("relay_release");
}

export async function relaySettingsRead(target: RelayTarget): Promise<RelaySettings> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RelaySettings>("relay_settings_read", { ...target });
}

/** Writes into the board's working memory and returns what the board holds afterwards; lost at power-off until saved. */
export async function relaySettingsWrite(target: RelayTarget, settings: RelaySettings): Promise<RelayWriteResult> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  return invoke<RelayWriteResult>("relay_settings_write", { ...target, settings });
}

/** Stores the working settings in the board's non-volatile memory. */
export async function relaySettingsSave(target: RelayTarget): Promise<void> {
  if (!inTauri()) throw new Error(BROWSER_MODE);
  await invoke("relay_settings_save", { ...target });
}

/** Writes a diagnostic line into the native log (used for video timing measurements). */
export function diagLog(message: string): void {
  if (inTauri()) void invoke("diag_log", { message }).catch(() => undefined);
}
