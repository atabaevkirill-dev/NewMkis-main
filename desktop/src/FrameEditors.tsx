import { Plus, RotateCcw, Trash2, X } from "lucide-react";
import { RETICLE_COLORS, clamp } from "./config";
import { CROP_LIMITS, MAX_GUIDES, NO_CROP, addThirds, aspectLabel, cropToAspect, isCropped, keptSize, type Size } from "./frame";
import { NumberField, Toggle } from "./ui";
import type { CropConfig, GuideAxis, GuideConfig } from "./types";

const percentOf = (fraction: number) => Math.round(fraction * 1000) / 10;
const fractionOf = (percent: number) => Math.round(clamp(percent / 100, CROP_LIMITS) * 10000) / 10000;

function CropRow({ label, value, onChange }: { label: string; value: number; onChange: (value: number) => void }) {
  return (
    <div className="slider-row">
      <span>{label}</span>
      <input type="range" min={CROP_LIMITS[0] * 100} max={100} step={0.1} value={percentOf(value)} aria-label={label} onChange={(event) => onChange(fractionOf(Number(event.target.value)))} />
      {/* Only in-range values are taken: clamping while typing would turn the «7» of «70» into the minimum. */}
      <NumberField value={percentOf(value)} unit="%" className="compact" min={CROP_LIMITS[0] * 100} max={100} onChange={(next) => next >= CROP_LIMITS[0] * 100 && next <= 100 && onChange(fractionOf(next))} />
    </div>
  );
}

/**
 * Centred crop of the optical picture, on each axis: with the proportions of the thermal picture and the zoom
 * that gives the same field of view, both panes show the scene alike.
 */
export function CropEditor({ crop, frame, reference, label, referenceLabel, onChange }: {
  crop: CropConfig;
  /** Size of this camera's stream, null while there is none. */
  frame: Size | null;
  /** Size of the thermal camera's stream, null while there is none. */
  reference: Size | null;
  label: string;
  referenceLabel: string;
  onChange: (crop: CropConfig) => void;
}) {
  const matched = frame && reference ? cropToAspect(frame, reference.width / reference.height) : null;
  const same = matched !== null && Math.abs(matched.width - crop.width) < 1e-3 && Math.abs(matched.height - crop.height) < 1e-3;
  return (
    <div className="crop-editor">
      <div className="panel-head">
        <strong>Кадр {label}</strong>
        <span className="spacer" />
        <button
          type="button"
          className={`chip ${same ? "active" : ""}`}
          disabled={!matched}
          onClick={() => matched && onChange(matched)}
          title={matched ? `Обрезать ${label} до пропорций ${referenceLabel} (${aspectLabel(reference!.width, reference!.height)}): дальше зумом ${label} подгоните поле зрения` : `Нужны видеопотоки ${label} и ${referenceLabel}`}
        >
          Как у {referenceLabel}
        </button>
        <button type="button" className="chip" disabled={!isCropped(crop)} onClick={() => onChange(NO_CROP)} title="Показывать кадр целиком">
          <RotateCcw /> Целиком
        </button>
      </div>
      <CropRow label="Ширина" value={crop.width} onChange={(width) => onChange({ ...crop, width })} />
      <CropRow label="Высота" value={crop.height} onChange={(height) => onChange({ ...crop, height })} />
      <p className="hint crop-numbers">
        {frame ? (
          <>
            {label} {frame.width}×{frame.height} → <b>{keptSize(frame, crop)}</b> · {aspectLabel(frame.width * crop.width, frame.height * crop.height)}
          </>
        ) : (
          `${label}: нет потока`
        )}
        {" · "}
        {referenceLabel} {reference ? `${reference.width}×${reference.height} · ${aspectLabel(reference.width, reference.height)}` : "нет потока"}
      </p>
      <p className="hint">Обрезка по центру: оси и перекрестия остаются на месте, сведение ищет по всему кадру. Видна на экране и в сплит-записи; отдельная запись остаётся как отдаёт камера.</p>
    </div>
  );
}

/** Guide lines shared by both panes: shown or not, on which panes, colour, positions. */
export function GuideEditor({ guides, labels, onChange, onAdd }: {
  guides: GuideConfig;
  labels: Record<"camera1" | "camera2", string>;
  onChange: (patch: Partial<GuideConfig>) => void;
  onAdd: (axis: GuideAxis) => void;
}) {
  const full = guides.lines.length >= MAX_GUIDES;
  const panes: { id: GuideConfig["panes"]; label: string }[] = [
    { id: "both", label: "оба окна" },
    { id: "camera1", label: labels.camera1 },
    { id: "camera2", label: labels.camera2 },
  ];
  return (
    <div className="guide-editor">
      <div className="panel-head">
        <strong>Линии</strong>
        <Toggle value={guides.enabled} onChange={(enabled) => onChange({ enabled })} title="Показывать линии · G" />
        <span className="spacer" />
        <div className="segmented" role="group" aria-label="Где показывать линии">
          {panes.map((pane) => (
            <button key={pane.id} type="button" className={guides.panes === pane.id ? "active" : ""} onClick={() => onChange({ panes: pane.id })} title={pane.id === "both" ? "Одни и те же линии в обоих окнах" : `Только в окне ${pane.label}`}>
              {pane.label}
            </button>
          ))}
        </div>
      </div>
      <div className="guide-actions">
        <button type="button" className="chip" disabled={full} onClick={() => onAdd("h")} title="Новая горизонтальная линия там, где больше места · H">
          <Plus /> Гориз.
        </button>
        <button type="button" className="chip" disabled={full} onClick={() => onAdd("v")} title="Новая вертикальная линия там, где больше места · V">
          <Plus /> Верт.
        </button>
        <button type="button" className="chip" disabled={full} onClick={() => onChange({ enabled: true, lines: addThirds(guides.lines) })} title="Линии на трети и двух третях кадра по обеим осям">
          Сетка ⅓
        </button>
        <button type="button" className="chip" disabled={!guides.lines.length} onClick={() => onChange({ lines: [] })} title="Убрать все линии">
          <Trash2 />
        </button>
        <div className="swatches">
          {RETICLE_COLORS.filter((color) => color !== "#000000").map((color) => (
            <button key={color} type="button" className={color === guides.color ? "active" : ""} style={{ background: color }} onClick={() => onChange({ color })} title={color} aria-label={`Цвет ${color}`} />
          ))}
          <input type="color" value={guides.color} onChange={(event) => onChange({ color: event.target.value })} title="Свой цвет" aria-label="Свой цвет линий" />
        </div>
      </div>
      {guides.lines.length ? (
        <div className="guide-list">
          {guides.lines.map((line, index) => (
            <div key={index} className="guide-row" title={line.axis === "h" ? "Горизонтальная: % высоты кадра сверху" : "Вертикальная: % ширины кадра слева"}>
              <i className={line.axis} />
              <NumberField
                value={percentOf(line.at)}
                unit="%"
                className="compact"
                min={0}
                max={100}
                onChange={(next) => next >= 0 && next <= 100 && onChange({ lines: guides.lines.map((item, slot) => (slot === index ? { ...item, at: Math.round((next / 100) * 10000) / 10000 } : item)) })}
              />
              <button type="button" onClick={() => onChange({ lines: guides.lines.filter((_, slot) => slot !== index) })} title="Убрать линию" aria-label="Убрать линию">
                <X />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <p className="hint">Линий нет: H / V или кнопки выше. На видео линию можно перетащить, двойной щелчок убирает её.</p>
      )}
    </div>
  );
}
