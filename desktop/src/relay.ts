import { RELAY_LIMITS } from "./config";
import type { RelaySettings, RelayStatus } from "./types";

export const RELAY_CHANNELS = [0, 1, 2] as const;

/** `list` with the entry at `index` changed. */
export const setAt = <T,>(list: T[], index: number, update: Partial<T>): T[] => list.map((item, position) => (position === index ? { ...item, ...update } : item));

const inRange = (value: number, [min, max]: readonly [number, number]) => Number.isInteger(value) && value >= min && value <= max;

/** What stops the settings from being written (the board keeps one byte per value); null when they can be. */
export function relayProblem(settings: RelaySettings): string | null {
  const unsigned: [string, number][] = [
    ["Порог переполюсовки", settings.vpolOffV],
    ["Номинальное напряжение", settings.vrangeV],
    ["Напряжение: выкл, %", settings.voltageOffPercent],
    ["Напряжение: вкл, %", settings.voltageOnPercent],
  ];
  for (const [name, value] of unsigned) {
    if (!inRange(value, RELAY_LIMITS.byte)) return `${name}: целое от ${RELAY_LIMITS.byte[0]} до ${RELAY_LIMITS.byte[1]}`;
  }
  for (const index of RELAY_CHANNELS) {
    for (const [name, pair] of [["перегрев", settings.overheat[index]], ["переохлаждение", settings.overcool[index]]] as const) {
      if (!inRange(pair.off, RELAY_LIMITS.celsius) || !inRange(pair.on, RELAY_LIMITS.celsius)) {
        return `Канал ${index + 1}, ${name}: целое от ${RELAY_LIMITS.celsius[0]} до ${RELAY_LIMITS.celsius[1]} °C`;
      }
    }
  }
  return null;
}

export const sameSettings = (a: RelaySettings | null, b: RelaySettings | null) => a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b);

export interface ChannelNote {
  text: string;
  /** A fault is shown red; otherwise the note is only information. */
  fault: boolean;
  hint: string;
}

/**
 * The short note under a channel: what the board reports wrong, or the temperature zone it is in. The board
 * reports the zone whether or not temperature control is on for the channel, and acts on it only when it is,
 * so without control a zone is information, not a fault.
 */
export function channelNote(status: RelayStatus, index: number, tempControl: boolean): ChannelNote | null {
  const channel = status.channels[index];
  if (channel.error) return { text: "ошибка выхода", fault: true, hint: "плата сообщает ошибку выхода" };
  if (channel.tempError) return { text: "ошибка температуры", fault: true, hint: "плата сообщает ошибку проверки температуры выхода" };
  const zones = status.zones[index];
  const zone = zones.overheat ? "перегрев" : zones.overcool ? "переохлаждение" : null;
  if (!zone) return null;
  return tempControl
    ? { text: zone, fault: true, hint: `температура канала в зоне «${zone}»; контроль температуры включён` }
    : { text: zone, fault: false, hint: `плата относит температуру к зоне «${zone}» по порогам канала, но контроль температуры (Temp) выключен: выход не блокируется` };
}

/** Voltage and polarity control: off, normal or failed. */
export function protectionLine(status: RelayStatus): string {
  const part = (name: string, check: boolean, error: boolean) => `${name}: ${check ? (error ? "ОШИБКА" : "норма") : "выкл"}`;
  return [part("напряжение", status.voltageCheck, status.voltageError), part("полярность", status.polarityCheck, status.polarityError)].join(" · ");
}

export const hex = (value: number, digits = 2) => `0x${value.toString(16).toUpperCase().padStart(digits, "0")}`;
