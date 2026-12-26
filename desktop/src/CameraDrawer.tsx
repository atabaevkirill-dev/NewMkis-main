import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, RefreshCw, RotateCcw, Save, Trash2, X, Zap } from "lucide-react";
import { getSecret, hasSecret, setSecret, thermalReset } from "./api";
import { CAMERA_SOURCES, isGige } from "./gige";
import { HikrobotEditor, UceEditor } from "./GigeEditors";
import { lensErrorText, lensStep } from "./lens";
import { LENS_STEP_LIMITS, RETICLE_COLORS, RETICLE_LIMITS, RETICLE_STYLES, clamp, defaultReticles, isIPv4, isStreamPath } from "./config";
import { NumberField, Section, Toggle } from "./ui";
import { CropEditor } from "./FrameEditors";
import { isCropped, keptSize } from "./frame";
import { ThermalEditor } from "./ThermalLayer";
import type { CameraConfig, FoundCamera, Notify, ProbeResult, ReticleConfig, ReticleStyle, ThermalReadings, VideoStats } from "./types";

type SectionId = "network" | "lens" | "reticle" | "thermal" | "frame" | "display";
const REVEAL_MS = 10_000;

function SecretField({ cameraId, label = "Пароль", notify, onStored }: { cameraId: string; label?: string; notify: Notify; onStored: () => void }) {
  const [stored, setStored] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [visible, setVisible] = useState(false);
  // True while the input shows the stored password (not something the operator typed).
  const [revealed, setRevealed] = useState(false);
  const revealedRef = useRef(false);
  const hideTimer = useRef<number | null>(null);

  const markRevealed = (value: boolean) => {
    revealedRef.current = value;
    setRevealed(value);
  };

  useEffect(() => {
    let alive = true;
    hasSecret(cameraId)
      .then((value) => alive && setStored(value))
      .catch(() => alive && setStored(null));
    return () => {
      alive = false;
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    };
  }, [cameraId]);

  const hide = () => {
    setVisible(false);
    if (revealedRef.current) setDraft("");
    markRevealed(false);
  };

  // Reveal is an explicit, temporary action: the stored password leaves the keychain only on request.
  const reveal = async () => {
    if (visible) return hide();
    if (!draft && stored) {
      try {
        setDraft(await getSecret(cameraId));
        markRevealed(true);
      } catch (error) {
        return notify(`Связка ключей: ${String(error)}`, "error");
      }
    }
    setVisible(true);
    if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(hide, REVEAL_MS);
  };

  const store = async (password: string) => {
    try {
      await setSecret(cameraId, password);
      setStored(Boolean(password));
      setDraft("");
      setVisible(false);
      markRevealed(false);
      notify(password ? "Пароль сохранён в системной связке ключей" : "Пароль удалён из связки ключей");
      onStored();
    } catch (error) {
      notify(`Связка ключей: ${String(error)}`, "error");
    }
  };

  return (
    <label className="field wide">
      <span>
        {label} {stored ? <b className="tag">в связке ключей</b> : stored === false ? <b className="tag muted">не задан</b> : null}
      </span>
      <div className="input-action">
        <input
          type={visible ? "text" : "password"}
          value={draft}
          autoComplete="off"
          spellCheck={false}
          placeholder={stored ? "•••••••• сохранён" : "Введите пароль"}
          onChange={(event) => {
            setDraft(event.target.value);
            markRevealed(false);
          }}
        />
        <button type="button" onClick={() => void reveal()} disabled={!draft && !stored} title={visible ? "Скрыть" : "Показать на 10 секунд"}>
          {visible ? <EyeOff /> : <Eye />}
        </button>
        <button type="button" onClick={() => void store(draft)} disabled={!draft || revealed} title="Сохранить в связке ключей">
          <Save />
        </button>
        {stored && (
          <button type="button" onClick={() => void store("")} title="Удалить пароль">
            <Trash2 />
          </button>
        )}
      </div>
    </label>
  );
}

/** Cameras found in the network; a click puts one into this slot and saves that. */
function FoundList({ camera, found, discovering, onDiscover, onPick, otherIp, otherLabel }: {
  camera: CameraConfig;
  found: FoundCamera[] | null;
  discovering: boolean;
  onDiscover: () => void;
  onPick: (camera: FoundCamera) => void;
  otherIp: string;
  otherLabel: string;
}) {
  return (
    <div className="found">
      <div className="found-head">
        <span>Камеры в сети</span>
        <button type="button" onClick={onDiscover} disabled={discovering}>
          {discovering ? "поиск…" : "обновить"}
        </button>
      </div>
      {found && found.length > 0 ? (
        found.map((item) => {
          const current = item.ip === camera.ip && item.source === camera.source;
          const unknown = item.source === "unknown";
          const mark = unknown ? "не поддерживается" : current ? "эта камера" : item.ip === otherIp ? otherLabel : item.otherSubnet ? "другая подсеть" : "";
          return (
            <button
              key={item.ip}
              type="button"
              className={`found-row ${current ? "current" : ""}`}
              disabled={current || unknown || item.otherSubnet}
              onClick={() => onPick(item)}
              title={item.otherSubnet ? "Вне сети этого ПК: задайте камере адрес из сети ПК утилитой производителя" : `Подключить ${item.ip} как эту камеру`}
            >
              <code>{item.ip}</code>
              <span>{[item.hardware, item.name].filter(Boolean).join(" · ") || (item.source === "rtsp" ? "ONVIF" : "GigE Vision")}</span>
              {mark && <em>{mark}</em>}
            </button>
          );
        })
      ) : (
        <small className="found-empty">{discovering || found === null ? "Поиск камер…" : "Камеры не найдены"}</small>
      )}
    </div>
  );
}

/**
 * Lens step in percent. Only in-range values are committed: clamping while typing would turn the
 * intermediate «0.0» of «0.05» into the minimum and rewrite the field under the operator's cursor.
 */
function StepField({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const [min, max] = LENS_STEP_LIMITS;
  return (
    <NumberField
      value={value}
      unit="%"
      className="compact"
      min={min}
      max={max}
      onChange={(next) => {
        if (next >= min && next <= max) onChange(next);
      }}
    />
  );
}

const USES: Record<"size" | "gap" | "radius" | "thickness", ReticleStyle[]> = {
  size: ["circleCross", "cross", "crossGap", "crossDot", "duplex", "tee", "brackets"],
  gap: ["circleCross", "crossGap", "crossDot", "duplex", "tee"],
  radius: ["circleCross", "circle", "dot", "brackets"],
  thickness: ["circleCross", "cross", "crossGap", "crossDot", "duplex", "tee", "circle", "brackets"],
};

function SliderRow({ label, value, range, sliderMax, unit, disabled, onChange }: {
  label: string;
  value: number;
  range: readonly [number, number];
  sliderMax?: number;
  unit: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  const top = sliderMax ?? range[1];
  return (
    <div className={`slider-row ${disabled ? "dim" : ""}`}>
      <span>{label}</span>
      <input type="range" min={range[0]} max={top} value={Math.min(value, top)} disabled={disabled} aria-label={label} onChange={(event) => onChange(Number(event.target.value))} />
      <NumberField value={value} integer unit={unit} className="compact" min={range[0]} max={range[1]} onChange={(next) => onChange(clamp(next, range))} />
    </div>
  );
}

function ReticleEditor({ reticles, onChange, linked, onLinkedChange, bothLabel }: {
  reticles: ReticleConfig[];
  onChange: (next: ReticleConfig[]) => void;
  linked: boolean;
  onLinkedChange: (linked: boolean) => void;
  bothLabel: string;
}) {
  const [slot, setSlot] = useState(0);
  const reticle = reticles[slot];
  const patch = (update: Partial<ReticleConfig>) => onChange(reticles.map((item, index) => (index === slot ? { ...item, ...update } : item)));
  const uses = (kind: keyof typeof USES) => USES[kind].includes(reticle.style);

  return (
    <div className="reticle-editor">
      <div className={`setting-line reticle-link ${linked ? "on" : ""}`}>
        <span>
          Применять к обоим окнам <small>{linked ? `изменения идут в ${bothLabel}` : "прицелы этого окна скопируются во второе"}</small>
        </span>
        <Toggle value={linked} onChange={onLinkedChange} title={`Одинаковые прицелы для ${bothLabel}`} />
      </div>
      <div className="slot-row">
        <div className="slots" role="tablist" aria-label="Прицелы">
          {reticles.map((item, index) => (
            <button key={index} role="tab" aria-selected={slot === index} className={slot === index ? "active" : ""} onClick={() => setSlot(index)} type="button" title={`Прицел ${index + 1}${item.enabled ? " · показан" : ""}`}>
              {index + 1}
              {item.enabled && <i />}
            </button>
          ))}
        </div>
        <Toggle value={reticle.enabled} onChange={(enabled) => patch({ enabled })} label="Показывать" />
      </div>
      <div className="slider-row">
        <span>Вид</span>
        <select value={reticle.style} onChange={(event) => patch({ style: event.target.value as ReticleStyle })}>
          {RETICLE_STYLES.map((style) => (
            <option key={style.value} value={style.value}>{style.label}</option>
          ))}
        </select>
      </div>
      <div className="slider-row">
        <span>Цвет</span>
        <div className="swatches">
          {RETICLE_COLORS.map((color) => (
            <button key={color} type="button" className={color === reticle.color ? "active" : ""} style={{ background: color }} onClick={() => patch({ color })} title={color} aria-label={`Цвет ${color}`} />
          ))}
          <input type="color" value={reticle.color} onChange={(event) => patch({ color: event.target.value })} title="Свой цвет" aria-label="Свой цвет" />
        </div>
      </div>
      <SliderRow label="Гориз." value={reticle.width} range={RETICLE_LIMITS.width} sliderMax={600} unit="px" disabled={!uses("size")} onChange={(width) => patch({ width })} />
      <SliderRow label="Верт." value={reticle.height} range={RETICLE_LIMITS.height} sliderMax={600} unit="px" disabled={!uses("size")} onChange={(height) => patch({ height })} />
      <SliderRow label="Толщина" value={reticle.thickness} range={RETICLE_LIMITS.thickness} unit="px" disabled={!uses("thickness")} onChange={(thickness) => patch({ thickness })} />
      <SliderRow label="Разрыв" value={reticle.gap} range={RETICLE_LIMITS.gap} sliderMax={120} unit="px" disabled={!uses("gap")} onChange={(gap) => patch({ gap })} />
      <SliderRow label="Радиус" value={reticle.radius} range={RETICLE_LIMITS.radius} sliderMax={200} unit="px" disabled={!uses("radius")} onChange={(radius) => patch({ radius })} />
      <SliderRow label="Непрозр." value={Math.round(reticle.opacity * 100)} range={[10, 100]} unit="%" onChange={(value) => patch({ opacity: value / 100 })} />
      <div className="slider-row offsets">
        <span>Смещение</span>
        <NumberField label="X" value={reticle.offsetX} integer unit="px" className="compact" min={RETICLE_LIMITS.offsetX[0]} max={RETICLE_LIMITS.offsetX[1]} onChange={(offsetX) => patch({ offsetX: clamp(offsetX, RETICLE_LIMITS.offsetX) })} />
        <NumberField label="Y" value={reticle.offsetY} integer unit="px" className="compact" min={RETICLE_LIMITS.offsetY[0]} max={RETICLE_LIMITS.offsetY[1]} onChange={(offsetY) => patch({ offsetY: clamp(offsetY, RETICLE_LIMITS.offsetY) })} />
      </div>
      <div className="reticle-actions">
        <Toggle value={reticle.outline} onChange={(outline) => patch({ outline })} label="Тёмная обводка" />
        <button type="button" onClick={() => patch({ ...defaultReticles()[slot], enabled: reticle.enabled })} title="Вернуть параметры по умолчанию">
          <RotateCcw /> Сброс
        </button>
      </div>
    </div>
  );
}

export function CameraDrawer({ camera, side, label, otherLabel, probe, video, otherVideo, streaming, onStreamingChange, onRestartStream, found, discovering, onDiscover, onPick, otherIp, thermal, onBosCapture, reticlesLinked, onClose, onChange, onReticlesChange, onReticlesLinkedChange, onProbe, notify }: {
  camera: CameraConfig;
  side: "left" | "right";
  label: string;
  otherLabel: string;
  probe: ProbeResult | undefined;
  video: VideoStats;
  /** Live state of the other camera's stream (its frame size for «crop like CAM 02»). */
  otherVideo: VideoStats;
  streaming: boolean;
  onStreamingChange: (on: boolean) => void;
  onRestartStream: () => void;
  found: FoundCamera[] | null;
  discovering: boolean;
  onDiscover: () => void;
  onPick: (camera: FoundCamera) => void;
  /** Address of the other camera slot, to mark it in the found list. */
  otherIp: string;
  /** Last temperatures of this camera (thermal camera only). */
  thermal: ThermalReadings | null;
  /** Captures a new BOS reference (thermal camera only). */
  onBosCapture: () => void;
  reticlesLinked: boolean;
  onClose: () => void;
  onChange: (patch: Partial<CameraConfig>) => void;
  onReticlesChange: (reticles: ReticleConfig[]) => void;
  onReticlesLinkedChange: (linked: boolean) => void;
  onProbe: () => void;
  notify: Notify;
}) {
  const [open, setOpen] = useState<SectionId | null>("network");
  // The drawer sits on the side of its pane (it moves when the panes are swapped); the accent stays with the camera.
  const accent = camera.id === "camera1" ? "blue" : "amber";
  const toggle = (id: SectionId) => setOpen((current) => (current === id ? null : id));
  const step = (mode: "zoom" | "focus", direction: 1 | -1) =>
    lensStep(camera, mode, direction, (error) => notify(`${label} · ${lensErrorText(camera, error)}`, "error"));
  const enabledReticles = camera.reticles.filter((reticle) => reticle.enabled).length;
  // Opening the drawer looks for cameras, so the list is current when the operator needs it.
  const discoverRef = useRef(onDiscover);
  discoverRef.current = onDiscover;
  useEffect(() => {
    discoverRef.current();
  }, []);
  const pathValid = camera.streamAuto ? camera.streamPath === "" || isStreamPath(camera.streamPath) : isStreamPath(camera.streamPath);

  return (
    <aside className={`camera-drawer ${side} ${accent}`} aria-label={`Настройки ${label}`}>
      <header className="drawer-head">
        <i className={`dot ${accent}`} />
        <div>
          <strong>{label}</strong>
          <small>{camera.id === "camera1" ? "оптическая" : "тепловизионная · эталон"}</small>
        </div>
        <span className={`link-state ${probe?.connected ? "on" : ""}`} title={probe?.error ?? undefined}>
          {probe ? (probe.connected ? "связь" : "нет связи") : "—"}
        </span>
        <button className="icon-button" onClick={onClose} type="button" title="Закрыть">
          <X />
        </button>
      </header>

      <div className="drawer-body">
        <Section title="Сеть и доступ" open={open === "network"} onToggle={() => toggle("network")}>
          <div className="setting-line">
            <span>Источник</span>
            <div className="segmented">
              {CAMERA_SOURCES.map((source) => (
                <button key={source.value} type="button" className={camera.source === source.value ? "active" : ""} title={source.title} onClick={() => onChange({ source: source.value })}>
                  {source.label}
                </button>
              ))}
            </div>
          </div>
          <div className="form-grid">
            <label className={`field wide ${isIPv4(camera.ip) ? "" : "invalid"}`}>
              <span>IP-адрес</span>
              <input value={camera.ip} spellCheck={false} onChange={(event) => onChange({ ip: event.target.value.trim() })} />
            </label>
            <FoundList camera={camera} found={found} discovering={discovering} onDiscover={onDiscover} onPick={onPick} otherIp={otherIp} otherLabel={otherLabel} />
            {!isGige(camera) && (<>
            <NumberField label="ONVIF порт" value={camera.onvifPort} integer min={1} max={65535} onChange={(onvifPort) => onChange({ onvifPort })} />
            <NumberField label="RTSP порт" value={camera.rtspPort} integer min={1} max={65535} onChange={(rtspPort) => onChange({ rtspPort })} />
            <label className="field wide">
              <span>Логин</span>
              <input value={camera.username} autoComplete="off" spellCheck={false} onChange={(event) => onChange({ username: event.target.value })} />
            </label>
            <SecretField cameraId={camera.id} notify={notify} onStored={() => { onRestartStream(); void thermalReset(camera.id); }} />
            {camera.id === "camera2" && (
              // Dahua-family firmware keeps ONVIF users apart from web users: the HTTP API (temperatures)
              // checks the web account, which may have another password. Stored as «<camera>-web».
              <SecretField cameraId={`${camera.id}-web`} label="Пароль веб-интерфейса" notify={notify} onStored={() => void thermalReset(camera.id)} />
            )}
            <div className="setting-line">
              <span>
                Путь потока по ONVIF <small>{camera.streamAuto ? "камера сообщает его сама при каждом подключении" : "путь задан вручную"}</small>
              </span>
              <Toggle value={camera.streamAuto} onChange={(streamAuto) => onChange({ streamAuto })} />
            </div>
            <label className={`field wide ${pathValid ? "" : "invalid"}`}>
              <span>{camera.streamAuto ? "Запасной путь RTSP" : "Путь RTSP-потока"}</span>
              <input
                value={camera.streamPath}
                spellCheck={false}
                placeholder={camera.streamAuto ? "нужен, только если камера не ответит по ONVIF" : "/media/video1"}
                onChange={(event) => onChange({ streamPath: event.target.value.trim() })}
              />
            </label>
            </>)}
          </div>
          {isGige(camera) && (
            <p className="hint">Видео без сжатия: гигабитный порт, Jumbo Packet 9014 на сетевой карте, адрес ПК в подсети камеры. Пароль не нужен.</p>
          )}
          {!isGige(camera) && !camera.streamAuto && (
            <p className="hint">
              Путь зависит от производителя: Uniview <code>/media/video1</code>, Dahua <code>/cam/realmonitor?channel=1&amp;subtype=0</code>, Beward <code>/av0_0</code>
            </p>
          )}
          <div className="row-actions">
            <button type="button" onClick={onProbe}>
              <RefreshCw /> Проверить связь
            </button>
            <button type="button" onClick={() => onStreamingChange(!streaming)} title={streaming ? "Остановить видеопоток" : "Открыть видеопоток"}>
              <Zap /> {streaming ? "Отключить" : "Подключить"}
            </button>
          </div>
          {streaming && (
            <p className={`hint ${video.state === "error" ? "error" : ""}`} title={video.message}>
              {video.state === "playing"
                ? `Поток ${video.width ?? "—"}×${video.height ?? "—"} · ${video.fps ?? "—"} FPS · пропущено кадров: ${video.dropped}`
                : video.state === "error" ? `Ошибка: ${video.message}` : "Подключение…"}
            </p>
          )}
          {streaming && video.state !== "error" && video.message && (
            <p className="hint" title={video.message}>
              {video.message}
            </p>
          )}
          <div className="setting-line">
            <span>Автоподключение</span>
            <Toggle value={camera.autoConnect} onChange={(autoConnect) => onChange({ autoConnect })} />
          </div>
        </Section>

        {isGige(camera) ? (
        <Section title={camera.source === "hikrobot" ? "Камера · Hikrobot" : "Ядро · UCE1212"} open={open === "lens"} onToggle={() => toggle("lens")}>
          {camera.source === "hikrobot"
            ? <HikrobotEditor camera={camera} onChange={(hikrobot) => onChange({ hikrobot })} />
            : <UceEditor camera={camera} notify={notify} />}
        </Section>
        ) : (
        <Section title="Объектив · ONVIF" open={open === "lens"} onToggle={() => toggle("lens")}>
          <div className="lens-grid">
            <span>ZOOM</span>
            <button type="button" onClick={() => step("zoom", -1)}>−</button>
            <button type="button" onClick={() => step("zoom", 1)}>+</button>
            <span>FOCUS</span>
            <button type="button" onClick={() => step("focus", -1)}>Near</button>
            <button type="button" onClick={() => step("focus", 1)}>Far</button>
          </div>
          <div className="setting-line">
            <span>Шаг зума <small>% диапазона, от {LENS_STEP_LIMITS[0]}</small></span>
            <StepField value={camera.zoomStepPercent} onChange={(zoomStepPercent) => onChange({ zoomStepPercent })} />
          </div>
          <div className="setting-line">
            <span>Шаг фокуса <small>% диапазона</small></span>
            <StepField value={camera.focusStepPercent} onChange={(focusStepPercent) => onChange({ focusStepPercent })} />
          </div>
          <p className="hint">Одно деление колеса или нажатие — один шаг. Колесо над видео — zoom · ПКМ + колесо — focus</p>
        </Section>
        )}

        <Section title="Перекрестие" badge={`${enabledReticles}/3${reticlesLinked ? " · оба окна" : ""}`} open={open === "reticle"} onToggle={() => toggle("reticle")}>
          <ReticleEditor
            reticles={camera.reticles}
            onChange={onReticlesChange}
            linked={reticlesLinked}
            onLinkedChange={onReticlesLinkedChange}
            bothLabel={`${label} и ${otherLabel}`}
          />
        </Section>

        {camera.id === "camera2" && (
          <Section
            title="Тепловизор"
            badge={`${isGige(camera) ? "без температур" : `${camera.thermal.spots.filter((spot) => spot.enabled).length}/3`}${camera.thermal.bos.enabled ? " · BOS" : ""}${thermal?.error ? " · ошибка" : ""}`}
            open={open === "thermal"}
            onToggle={() => toggle("thermal")}
          >
            <ThermalEditor
              camera={camera}
              thermal={camera.thermal}
              readings={thermal}
              onChange={(next) => onChange({ thermal: next })}
              onRetry={() => void thermalReset(camera.id)}
              onBosCapture={onBosCapture}
            />
          </Section>
        )}

        {camera.id === "camera1" && (
          <Section
            title="Кадр · обрезка"
            badge={isCropped(camera.crop) ? (video.width && video.height ? keptSize({ width: video.width, height: video.height }, camera.crop) : "обрезан") : undefined}
            open={open === "frame"}
            onToggle={() => toggle("frame")}
          >
            <CropEditor
              crop={camera.crop}
              frame={video.width && video.height ? { width: video.width, height: video.height } : null}
              reference={otherVideo.width && otherVideo.height ? { width: otherVideo.width, height: otherVideo.height } : null}
              label={label}
              referenceLabel={otherLabel}
              onChange={(crop) => onChange({ crop })}
            />
          </Section>
        )}

        <Section
          title="Отображение"
          badge={[camera.flipX && "↔", camera.flipY && "↕"].filter(Boolean).join(" ") || undefined}
          open={open === "display"}
          onToggle={() => toggle("display")}
        >
          <div className="setting-line">
            <span>
              Отразить по горизонтали <small>лево ↔ право</small>
            </span>
            <Toggle value={camera.flipX} onChange={(flipX) => onChange({ flipX })} />
          </div>
          <div className="setting-line">
            <span>
              Отразить по вертикали <small>верх ↔ низ · вместе с горизонталью — поворот на 180°</small>
            </span>
            <Toggle value={camera.flipY} onChange={(flipY) => onChange({ flipY })} />
          </div>
          <p className="hint">Отражение видно на экране, в сплит-записи, в сведении и точках тепловизора. Отдельная запись без перекодирования остаётся как отдаёт камера. Кнопки поворотки инвертируются отдельно (TL.0009 → «Инверт PAN/TILT»).</p>
          <div className="setting-line">
            <span>
              OSD камеры <small>имя · FPS · протокол</small>
            </span>
            <Toggle value={camera.osd} onChange={(osd) => onChange({ osd })} />
          </div>
          {!isGige(camera) && (
            <div className="setting-line">
              <span>Профиль потока</span>
              <strong>{camera.profile}</strong>
            </div>
          )}
        </Section>
      </div>
    </aside>
  );
}
