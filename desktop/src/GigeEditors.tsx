import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Save } from "lucide-react";
import { hikrobotStatus, inTauri, uceStatus } from "./api";
import { CORE_ZOOM, HIKROBOT_LIMITS, setCore, useCoreValues } from "./gige";
import { NumberField, Toggle } from "./ui";
import type { CameraConfig, CoreSetting, CoreStatus, HikrobotSettings, HikrobotStatus, Notify } from "./types";

/** Slider with a number field. Only in-range numbers are committed, so typing «5000» is not cut off at «5». */
function SettingSlider({ label, value, range, sliderMax, unit, digits = 0, log = false, disabled = false, title, onChange }: {
  label: string;
  value: number;
  range: readonly [number, number];
  sliderMax?: number;
  unit: string;
  digits?: number;
  /** Every decade gets the same travel. */
  log?: boolean;
  disabled?: boolean;
  title?: string;
  onChange: (value: number) => void;
}) {
  const [min, max] = [range[0], sliderMax ?? range[1]];
  const round = (next: number) => Math.round(next * 10 ** digits) / 10 ** digits;
  const position = log ? (1000 * Math.log(Math.max(value, min) / min)) / Math.log(max / min) : value;
  const from = (next: number) => round(log ? min * (max / min) ** (next / 1000) : next);
  return (
    <div className={`slider-row ${disabled ? "dim" : ""}`} title={title}>
      <span>{label}</span>
      <input type="range" min={log ? 0 : min} max={log ? 1000 : max} step={log ? 1 : 10 ** -digits} value={Math.min(position, log ? 1000 : max)} disabled={disabled} aria-label={label} onChange={(event) => onChange(from(Number(event.target.value)))} />
      <NumberField
        value={round(value)}
        unit={unit}
        className="compact"
        onChange={(next) => {
          if (!disabled && next >= range[0] && next <= range[1]) onChange(round(next));
        }}
      />
    </div>
  );
}

const STATUS_MS = 1500;

/** Settings of a Hikrobot GigE Vision camera, beside what the camera itself reports. */
export function HikrobotEditor({ camera, onChange }: { camera: CameraConfig; onChange: (settings: HikrobotSettings) => void }) {
  const settings = camera.hikrobot;
  const patch = (update: Partial<HikrobotSettings>) => onChange({ ...settings, ...update });
  const [status, setStatus] = useState<HikrobotStatus | null>(null);
  const [error, setError] = useState("");
  const { ip } = camera;

  useEffect(() => {
    setStatus(null);
    setError("");
    if (!inTauri()) return;
    let alive = true;
    let timer = 0;
    const poll = async () => {
      try {
        const next = await hikrobotStatus(ip);
        if (!alive) return;
        setStatus(next);
        setError("");
      } catch (failure) {
        if (!alive) return;
        setStatus(null);
        setError(String(failure));
      }
      timer = window.setTimeout(() => void poll(), STATUS_MS);
    };
    void poll();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [ip]);

  const maxGain = status ? Math.min(status.gainMaxDb, HIKROBOT_LIMITS.gainDb[1]) : 24;
  return (
    <>
      <div className="setting-line">
        <span>Автовыдержка <small>{status ? `сейчас ${status.exposureUs.toLocaleString("ru-RU")} мкс` : "—"}</small></span>
        {/* Switching to manual keeps the brightness the camera has just found. */}
        <Toggle value={settings.exposureAuto} onChange={(exposureAuto) => patch({ exposureAuto, ...(!exposureAuto && status ? { exposureUs: Math.min(Math.max(status.exposureUs, HIKROBOT_LIMITS.exposureUs[0]), HIKROBOT_LIMITS.exposureUs[1]) } : {}) })} />
      </div>
      {!settings.exposureAuto && (
        <SettingSlider label="Выдержка" value={settings.exposureUs} range={HIKROBOT_LIMITS.exposureUs} unit="мкс" log title="Длинная выдержка снижает частоту кадров" onChange={(exposureUs) => patch({ exposureUs })} />
      )}
      <div className="setting-line">
        <span>Автоусиление <small>{status ? `сейчас ${status.gainDb.toFixed(1)} дБ` : "—"}</small></span>
        <Toggle value={settings.gainAuto} onChange={(gainAuto) => patch({ gainAuto, ...(!gainAuto && status ? { gainDb: status.gainDb } : {}) })} />
      </div>
      {!settings.gainAuto && (
        <SettingSlider label="Усиление" value={settings.gainDb} range={[HIKROBOT_LIMITS.gainDb[0], maxGain]} unit="дБ" digits={1} onChange={(gainDb) => patch({ gainDb })} />
      )}
      <SettingSlider label="Частота" value={settings.fps} range={HIKROBOT_LIMITS.fps} sliderMax={30} unit="к/с" title="5 Мп при 10 к/с — около 400 Мбит/с" onChange={(fps) => patch({ fps })} />
      <div className="setting-line">
        <span>Биннинг 2×2 <small>вчетверо меньше трафик, светлее картинка</small></span>
        <Toggle value={settings.binning} onChange={(binning) => patch({ binning })} />
      </div>
      {status && (
        <p className="hint" title={`Прошивка ${status.version}`}>
          {status.model} · № {status.serial} · {status.width}×{status.height} · до {status.fps.toFixed(1)} к/с · пакет {status.packetSize}
        </p>
      )}
      {error && <p className="hint error">{error}</p>}
      <p className="hint">Зум и фокус — кольцами на объективе. Вместе с UCE1212 на одном гигабитном порту держите не больше 10 к/с.</p>
    </>
  );
}

const CORE_PALETTES = ["Белый горячий", "Молния (Fulgurite)", "Железо (Iron Red)", "Горячее железо", "Медицинская", "Арктика", "Радуга 1", "Радуга 2", "Tint", "Чёрный горячий"];
const TONES = ["тёплый", "холодный", "зелёный"];
const levels = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => ({ value: from + index, label: String(from + index) }));
const named = (labels: string[]) => labels.map((label, value) => ({ value, label }));

const CORE_FIELDS: { setting: CoreSetting; label: string; options: { value: number; label: string }[] }[] = [
  { setting: "palette", label: "Палитра", options: named(CORE_PALETTES) },
  { setting: "tone", label: "Тон", options: named(TONES) },
  { setting: "zoom", label: "Цифр. зум", options: levels(...CORE_ZOOM).map((item) => ({ ...item, label: `×${item.value}` })) },
  { setting: "brightness", label: "Яркость", options: levels(1, 5) },
  { setting: "contrast", label: "Контраст", options: levels(1, 5) },
  { setting: "noiseReduction", label: "Шумопод.", options: levels(1, 3) },
  { setting: "detail", label: "Детали", options: levels(1, 4) },
  { setting: "calibrationInterval", label: "Автокалибр.", options: [0, 1, 2, 5, 10, 15, 20, 30, 60, 100].map((value) => ({ value, label: value ? `каждые ${value} мин` : "только вручную" })) },
];
const COOL_TONE = 1;

/** Settings of the UCE1212 thermal core. It cannot be asked for them, so only what was sent is shown. */
export function UceEditor({ camera, notify }: { camera: CameraConfig; notify: Notify }) {
  const { ip } = camera;
  const values = useCoreValues(ip);
  const [status, setStatus] = useState<CoreStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!inTauri()) return;
    setBusy(true);
    try {
      setStatus(await uceStatus(ip));
      setError("");
    } catch (failure) {
      setStatus(null);
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }, [ip]);
  useEffect(() => {
    setStatus(null);
    void load();
  }, [load]);

  const send = async (setting: CoreSetting, value: number, done?: string) => {
    setBusy(true);
    try {
      // The core draws its colour palettes only in the cool tone.
      if (setting === "palette" && value > 0 && values.tone !== COOL_TONE) await setCore(ip, "tone", COOL_TONE);
      await setCore(ip, setting, value);
      setError("");
      if (done) notify(done);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {CORE_FIELDS.map(({ setting, label, options }) => (
        <div className="slider-row" key={setting}>
          <span>{label}</span>
          <select value={values[setting] ?? ""} disabled={busy} onChange={(event) => void send(setting, Number(event.target.value))}>
            {values[setting] === undefined && <option value="">как в тепловизоре</option>}
            {options.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </div>
      ))}
      <div className="setting-line">
        <span>Стоп-кадр</span>
        <Toggle value={values.freeze === 1} disabled={busy} onChange={(on) => void send("freeze", on ? 1 : 0)} />
      </div>
      <div className="setting-line">
        <span>Шторка закрыта <small>картинка пропадёт, пока не откроете</small></span>
        <Toggle value={values.shutter === 0} disabled={busy} onChange={(closed) => void send("shutter", closed ? 0 : 1)} />
      </div>
      <div className="row-actions">
        <button type="button" disabled={busy} onClick={() => void send("shutterCalibration", 1, "Калибровка по шторке запущена")} title="Короткая калибровка: шторка закроется и откроется">
          Калибровка шторкой
        </button>
        <button type="button" disabled={busy} onClick={() => void send("sceneCalibration", 1, "Калибровка по сцене запущена")} title="Перед калибровкой наведите тепловизор на ровный фон">
          По сцене
        </button>
      </div>
      <div className="row-actions">
        <button type="button" disabled={busy} onClick={() => void send("save", 1, "Настройки записаны в память тепловизора")} title="Иначе после выключения питания вернутся прежние настройки">
          <Save /> Записать в тепловизор
        </button>
        <button type="button" disabled={busy} onClick={() => void load()} title="Прочитать состояние ядра">
          <RefreshCw className={busy ? "spin" : ""} /> Состояние
        </button>
      </div>
      {status && (
        <p className="hint">
          Детектор {status.detectorCelsius.toFixed(1)} °C · прошивка {status.firmware} · № {status.machineId} · автокалибровка {status.calibrationMinutes ? `каждые ${status.calibrationMinutes} мин` : "выключена"}
        </p>
      )}
      {error && <p className="hint error">{error}</p>}
      <p className="hint">Ядро не сообщает свои настройки: показано то, что отправлено отсюда. Колесо над видео — цифровой зум ядра.</p>
    </>
  );
}
