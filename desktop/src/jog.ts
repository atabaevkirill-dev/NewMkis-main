import type { JogDirection } from "./api";

/** What each direction moves: PAN −1 left / +1 right, TILT +1 up / −1 down, 0 still. */
export const AXES: Record<JogDirection, [pan: number, tilt: number]> = {
  left: [-1, 0],
  right: [1, 0],
  up: [0, 1],
  down: [0, -1],
  upLeft: [-1, 1],
  upRight: [1, 1],
  downLeft: [-1, -1],
  downRight: [1, -1],
};

/** The direction to send with the mounting inversion applied axis by axis (a diagonal may flip one of them). */
export function sentDirection(direction: JogDirection, invertPan: boolean, invertTilt: boolean): JogDirection {
  const [pan, tilt] = AXES[direction];
  const wanted: [number, number] = [invertPan ? -pan : pan, invertTilt ? -tilt : tilt];
  return (Object.keys(AXES) as JogDirection[]).find((key) => AXES[key][0] === wanted[0] && AXES[key][1] === wanted[1]) ?? direction;
}
