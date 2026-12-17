// Checks when the alignment says «aligned»: the tracker alone, then the whole chain on frames where the thermal
// picture moves up to the optical one. node --experimental-strip-types scripts/alignment-check.mjs
import { AlignmentTracker, landedError } from "../src/alignment.ts";
import { downsample, edgePyramid, grayFromRgba, register } from "../src/registration.ts";
import { OPTICAL, THERMAL, makeWorld, optical, random, shoot, thermal } from "./synthetic.mjs";

let failed = 0;
const expect = (condition, message) => {
  if (!condition) {
    failed += 1;
    console.log(`  FAIL: ${message}`);
  }
};

const TOLERANCE = 3;
const HOLD = 1200;
const STEP = 450;

// ---- the tracker alone
{
  const tracker = new AlignmentTracker();
  const run = (errors, from = 0) => errors.map((dx, i) => tracker.update({ dx, dy: -dx / 2 }, from + i * STEP, TOLERANCE, HOLD));
  // Inside the tolerance from the start: aligned once the hold has passed, and told once.
  let results = run([1, 1.2, 0.8, 1.1, 0.9, 1, 1]);
  console.log("inside from the start:", results.map((r) => (r.aligned ? "A" : ".")).join(""), `(became aligned ${results.filter((r) => r.becameAligned).length}×)`);
  // The third sample is the first that can be called steady (t = 900 ms); 1200 ms later, at the sixth, it is aligned.
  expect(results.map((r) => r.aligned).join() === [false, false, false, false, false, true, true].join(), "aligned exactly when the hold has passed");
  expect(results.filter((r) => r.becameAligned).length === 1, "the signal is given once");

  // One wild measurement among good ones does not break it (median of five, the extremes set aside).
  tracker.reset();
  results = run([1, 1, 1, 1, 1, 1, 40, 1, 1, 1], 100000);
  console.log("one outlier:", results.map((r) => (r.aligned ? "A" : ".")).join(""));
  expect(results.slice(5).every((r) => r.aligned), "an outlier broke the hold");

  // At the edge of the tolerance it stays; clearly outside it drops.
  tracker.reset();
  run([1, 1, 1, 1, 1, 1, 1, 1], 150000);
  results = run([3.6, 3.6, 3.6, 3.6, 3.6], 200000);
  expect(results.every((r) => r.aligned), "noise just outside the tolerance made it blink");
  results = run([4.5, 4.5, 4.5, 4.5, 4.5], 300000);
  console.log("drifting out:", results.map((r) => (r.aligned ? "A" : ".")).join(""));
  expect(!results[4].aligned, "a clear departure kept it aligned");

  // Moving through the tolerance never reaches the hold.
  tracker.reset();
  results = run([9, 6, 3, 1, -1, -3, -6, -9], 400000);
  expect(results.every((r) => !r.aligned), "sweeping across the tolerance counted as aligned");
  tracker.reset();
  results = run([1, 1, 1], 500000);
  expect(results.every((r) => !r.aligned), "reset did not clear the hold");
}

// ---- the whole chain: frames → match → error → decision
{
  const world = makeWorld(21);
  const cx = world.width / 2, cy = world.height / 2;
  const pitchOptical = 1.5, pitchThermal = 3.0;
  const rnd = random(77);
  const half = (rgba, size) => downsample(grayFromRgba(rgba, size.width, size.height));
  const opticalMaps = edgePyramid(half(shoot(world, OPTICAL.width, OPTICAL.height, cx, cy, pitchOptical, optical, rnd), OPTICAL));
  // Both pictures are shown at the same size on screen, reticles in the middle.
  const framing = (size) => ({ width: size.width, height: size.height, scale: 0.5, factorX: 2, factorY: 2 });
  const reticles = [{ enabled: true, offsetX: 0, offsetY: 0 }];
  const tracker = new AlignmentTracker();
  // The thermal axis comes to the optical one: the offsets (optical px) the operator brings it through, then holds it there.
  const path = [[60, -40], [45, -30], [30, -22], [18, -12], [9, -6], [4, -2.5], [2, -1], [1, -0.5], [0.5, 0], [0, 0.5], [0, 0], [0.5, 0], [0, 0], [0, 0], [0.5, -0.5]];
  let hint = null;
  let alignedAt = null;
  let signals = 0;
  const lines = [];
  path.forEach(([dx, dy], index) => {
    const thermalMaps = edgePyramid(half(shoot(world, THERMAL.width, THERMAL.height, cx + dx * pitchOptical, cy + dy * pitchOptical, pitchThermal, thermal, rnd), THERMAL));
    let match = hint ? register(opticalMaps, thermalMaps, { scaleMin: 0.2, scaleMax: 6, hint }) : null;
    if (!match || match.score < 0.3) match = register(opticalMaps, thermalMaps, { scaleMin: 0.2, scaleMax: 6 });
    if (!match || match.score < 0.3) {
      lines.push(`${index}: no match`);
      expect(false, `step ${index}: no match`);
      return;
    }
    hint = match;
    const landed = landedError(match, framing(OPTICAL), reticles, framing(THERMAL), reticles);
    const result = tracker.update(landed, index * STEP, TOLERANCE, HOLD);
    if (result.becameAligned) {
      signals += 1;
      alignedAt ??= index;
    }
    lines.push(`${String(index).padStart(2)}: truth ${dx.toFixed(1).padStart(5)}/${dy.toFixed(1).padStart(5)}  measured ${landed.dx.toFixed(1).padStart(5)}/${landed.dy.toFixed(1).padStart(5)}  filtered ${result.error.dx.toFixed(1).padStart(5)}/${result.error.dy.toFixed(1).padStart(5)}  ${result.aligned ? "ALIGNED" : ""}`);
    expect(Math.abs(landed.dx - dx) < 1.5 && Math.abs(landed.dy - dy) < 1.5, `step ${index}: measured ${landed.dx.toFixed(1)}/${landed.dy.toFixed(1)}, truth ${dx}/${dy}`);
  });
  console.log(lines.join("\n"));
  expect(signals === 1, `the signal was given ${signals}× instead of once`);
  // Inside the tolerance from step 6 on; the median and the steadiness need a few samples to follow, then the hold.
  expect(alignedAt !== null && alignedAt >= 10 && alignedAt <= 14, `aligned at step ${alignedAt}, expected between 10 and 14`);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
