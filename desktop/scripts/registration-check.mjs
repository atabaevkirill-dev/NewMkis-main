// Checks src/registration.ts on synthetic scenes with a known answer: node --experimental-strip-types scripts/registration-check.mjs
import { downsample, edgePyramid, grayFromRgba, register } from "../src/registration.ts";
import { OPTICAL, THERMAL, makeWorld, optical, random, shoot, thermal } from "./synthetic.mjs";

/** Makes both pictures, registers them, and returns the error of the match in optical pixels at the thermal centre and at a corner. */
function trial(name, { seed, pitchOptical, pitchThermal, offsetX, offsetY, hint = null, scaleMin = 0.5, scaleMax = 6, look = thermal }) {
  const world = makeWorld(seed);
  const rnd = random(seed + 99);
  const cx = world.width / 2, cy = world.height / 2;
  const opticalRgba = shoot(world, OPTICAL.width, OPTICAL.height, cx, cy, pitchOptical, optical, rnd);
  // The thermal axis points `offset` optical pixels away from the optical axis.
  const thermalRgba = shoot(world, THERMAL.width, THERMAL.height, cx + offsetX * pitchOptical, cy + offsetY * pitchOptical, pitchThermal, look, rnd);
  const started = performance.now();
  const half = (rgba, size) => downsample(grayFromRgba(rgba, size.width, size.height));
  const a = edgePyramid(half(opticalRgba, OPTICAL));
  const b = edgePyramid(half(thermalRgba, THERMAL));
  const prepared = performance.now();
  const match = register(a, b, { scaleMin, scaleMax, hint });
  const elapsed = performance.now() - started;
  // Truth, in full-resolution edge coordinates: optical = scale · thermal + offset.
  const scale = pitchThermal / pitchOptical;
  const truthAt = (u, v) => ({
    x: (cx + offsetX * pitchOptical + (u - THERMAL.width / 2) * pitchThermal - cx) / pitchOptical + OPTICAL.width / 2,
    y: (cy + offsetY * pitchOptical + (v - THERMAL.height / 2) * pitchThermal - cy) / pitchOptical + OPTICAL.height / 2,
  });
  if (!match) {
    console.log(`${name}: NO MATCH (${elapsed.toFixed(0)} ms)`);
    return { match: null, error: Infinity };
  }
  // The levels are half-size pictures: edge coordinates double.
  const predict = (u, v) => ({ x: 2 * (u / 2 + match.shiftX) * match.scale, y: 2 * (v / 2 + match.shiftY) * match.scale });
  const errors = [[THERMAL.width / 2, THERMAL.height / 2], [40, 40], [600, 470]].map(([u, v]) => {
    const p = predict(u, v), t = truthAt(u, v);
    return Math.hypot(p.x - t.x, p.y - t.y);
  });
  const worst = Math.max(...errors);
  console.log(
    `${name}: scale ${match.scale.toFixed(3)} (true ${scale.toFixed(3)}), score ${match.score.toFixed(3)}, rival ${match.rival.toFixed(3)}, ` +
      `error centre ${errors[0].toFixed(2)} px, corners ${errors[1].toFixed(2)}/${errors[2].toFixed(2)} px, ${elapsed.toFixed(0)} ms (maps ${(prepared - started).toFixed(0)} ms)`,
  );
  return { match, error: worst, centreError: errors[0], scale };
}

let failed = 0;
const expect = (condition, message) => {
  if (!condition) {
    failed += 1;
    console.log(`  FAIL: ${message}`);
  }
};

// The pictures coincide: the thermal axis is on the optical one.
for (const [name, options] of [
  ["aligned, same field of view (scale 1.0)", { seed: 1, pitchOptical: 2.0, pitchThermal: 2.0, offsetX: 0, offsetY: 0 }],
  ["aligned, thermal coarser (scale 2.0)", { seed: 2, pitchOptical: 1.5, pitchThermal: 3.0, offsetX: 0, offsetY: 0 }],
  ["aligned, optical zoomed in (scale 3.4)", { seed: 3, pitchOptical: 0.9, pitchThermal: 3.0, offsetX: 0, offsetY: 0 }],
  ["aligned, optical wide (scale 0.8)", { seed: 4, pitchOptical: 1.8, pitchThermal: 1.44, offsetX: 0, offsetY: 0 }],
  ["aligned, thermal narrow, optical wide (scale 0.4)", { seed: 13, pitchOptical: 1.8, pitchThermal: 0.72, offsetX: 0, offsetY: 0, scaleMin: 0.2 }],
  ["off by (+60, −30) optical px, scale 0.4", { seed: 14, pitchOptical: 1.8, pitchThermal: 0.72, offsetX: 60, offsetY: -30, scaleMin: 0.2 }],
  ["aligned, faint thermal contrast (scale 2.0)", { seed: 9, pitchOptical: 1.5, pitchThermal: 3.0, offsetX: 0, offsetY: 0, look: Object.assign((v) => 140 - 0.18 * v, { noise: 16 }) }],
]) {
  const result = trial(name, options);
  expect(result.match !== null && Math.abs(Math.log(result.match.scale / result.scale)) < 0.03, `${name}: scale off`);
  expect(result.centreError < 2.0, `${name}: centre error ${result.centreError?.toFixed(2)} px`);
  expect(result.match !== null && result.match.score > 0.25, `${name}: score ${result.match?.score.toFixed(3)} too low`);
}

// Not aligned: the thermal axis is off the optical one by tens of optical pixels.
for (const [name, options] of [
  ["off by (+38, −21) optical px, scale 2.0", { seed: 5, pitchOptical: 1.5, pitchThermal: 3.0, offsetX: 38, offsetY: -21 }],
  ["off by (−120, +64) optical px, scale 1.6", { seed: 6, pitchOptical: 1.8, pitchThermal: 2.9, offsetX: -120, offsetY: 64 }],
  ["off by (+7, +4) optical px, scale 2.4", { seed: 7, pitchOptical: 1.2, pitchThermal: 2.9, offsetX: 7, offsetY: 4 }],
]) {
  const result = trial(name, options);
  expect(result.match !== null && result.centreError < 2.0, `${name}: centre error ${result.centreError?.toFixed(2)} px`);
}

// Tracking: a later frame searched near the last result.
{
  const first = trial("tracking: first frame", { seed: 8, pitchOptical: 1.5, pitchThermal: 3.0, offsetX: 20, offsetY: 10 });
  const next = trial("tracking: moved by 6 px, from the hint", { seed: 8, pitchOptical: 1.5, pitchThermal: 3.0, offsetX: 26, offsetY: 10, hint: first.match });
  expect(next.match !== null && next.centreError < 2.0, "tracking: error");
}

// Two scenes that have nothing in common must not look like a match.
{
  const world1 = makeWorld(11), world2 = makeWorld(12);
  const rnd = random(5);
  const a = edgePyramid(downsample(grayFromRgba(shoot(world1, OPTICAL.width, OPTICAL.height, 1200, 900, 1.5, optical, rnd), OPTICAL.width, OPTICAL.height)));
  const b = edgePyramid(downsample(grayFromRgba(shoot(world2, THERMAL.width, THERMAL.height, 1200, 900, 3, thermal, rnd), THERMAL.width, THERMAL.height)));
  const match = register(a, b, { scaleMin: 0.5, scaleMax: 6 });
  console.log(`unrelated scenes: score ${match ? match.score.toFixed(3) : "none"}`);
  expect(!match || match.score < 0.2, "unrelated scenes correlate");
}

// A blank wall: no edges, nothing to match.
{
  const flat = new Uint8ClampedArray(OPTICAL.width * OPTICAL.height * 4).fill(120);
  const flatThermal = new Uint8ClampedArray(THERMAL.width * THERMAL.height * 4).fill(90);
  const match = register(edgePyramid(downsample(grayFromRgba(flat, OPTICAL.width, OPTICAL.height))), edgePyramid(downsample(grayFromRgba(flatThermal, THERMAL.width, THERMAL.height))), { scaleMin: 0.5, scaleMax: 6 });
  console.log(`blank wall: ${match ? `score ${match.score.toFixed(3)}` : "none"}`);
  expect(!match || match.score < 0.1, "a blank wall matched");
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
