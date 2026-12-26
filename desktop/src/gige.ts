import { useSyncExternalStore } from "react";
import { uceSet } from "./api";
import type { CameraConfig, CameraSource, CoreSetting, HikrobotSettings } from "./types";

/** GigE Vision control port (UDP). */
export const GVCP_PORT = 3956;

export const CAMERA_SOURCES: { value: CameraSource; label: string; title: string }[] = [
  { value: "rtsp", label: "RTSP / ONVIF", title: "IP-камера: видео по RTSP, управление по ONVIF" },
  { value: "hikrobot", label: "Hikrobot", title: "Камера машинного зрения GigE Vision, например MV-CS050-10GM-PRO" },
  { value: "uce1212", label: "UCE1212", title: "Тепловизионное ядро UCE1212 с Ethernet-модулем (GigE Vision)" },
];

/** Must match `HikrobotSettings::validate` in gige.rs; the camera narrows them further by itself. */
export const HIKROBOT_LIMITS = { exposureUs: [15, 1_000_000], gainDb: [0, 48], fps: [1, 200] } as const;

/** 10 fps leaves room on a gigabit port for the thermal camera (≈ 530 Mbit/s) beside 5 MP (≈ 400 Mbit/s). */
export const defaultHikrobot = (): HikrobotSettings => ({ exposureAuto: true, exposureUs: 10_000, gainAuto: true, gainDb: 0, fps: 10, binning: false });

type Connection = Pick<CameraConfig, "source" | "onvifPort">;
export const isGige = (camera: Pick<CameraConfig, "source">) => camera.source !== "rtsp";
/** Port the reachability check talks to. */
export const controlPort = (camera: Connection) => (isGige(camera) ? GVCP_PORT : camera.onvifPort);
export const cameraProtocol = (camera: Pick<CameraConfig, "source">) =>
  camera.source === "hikrobot" ? "GigE Vision · Hikrobot" : camera.source === "uce1212" ? "GigE Vision · UCE1212" : "ONVIF / RTSP";

/** `source` argument of the native `gige_stream_start`. */
export const nativeSource = (camera: CameraConfig) => (camera.source === "hikrobot" ? { kind: "hikrobot", settings: camera.hikrobot } : { kind: "uce1212" });

// ——— UCE1212 core ———

export type CoreValues = Partial<Record<CoreSetting, number>>;

/** The core cannot be asked for its settings: these are the values sent to each address since the app started. */
const sent = new Map<string, CoreValues>();
const listeners = new Set<() => void>();
const NOTHING_SENT: CoreValues = {};

export const coreValues = (ip: string) => sent.get(ip) ?? NOTHING_SENT;

export async function setCore(ip: string, setting: CoreSetting, value: number): Promise<void> {
  await uceSet(ip, setting, value);
  sent.set(ip, { ...coreValues(ip), [setting]: value });
  for (const listener of listeners) listener();
}

export function useCoreValues(ip: string): CoreValues {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => coreValues(ip),
  );
}

export const CORE_ZOOM = [1, 8] as const;
const zoomTargets = new Map<string, number>();
const zooming = new Set<string>();

/** One digital zoom step of the core. Steps made while a command runs are merged into the next one. */
export async function coreZoomStep(ip: string, direction: 1 | -1): Promise<void> {
  const from = zoomTargets.get(ip) ?? coreValues(ip).zoom;
  const next = Math.min(CORE_ZOOM[1], Math.max(CORE_ZOOM[0], (from ?? CORE_ZOOM[0]) + direction));
  if (next === from) return;
  zoomTargets.set(ip, next);
  if (zooming.has(ip)) return;
  zooming.add(ip);
  try {
    for (;;) {
      const target = zoomTargets.get(ip);
      if (target === undefined || target === coreValues(ip).zoom) return;
      await setCore(ip, "zoom", target);
    }
  } finally {
    zooming.delete(ip);
    zoomTargets.delete(ip);
  }
}
