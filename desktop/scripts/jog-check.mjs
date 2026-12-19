// Checks what the D-pad sends: every direction, with the mounting inversion applied axis by axis.
// node --experimental-strip-types scripts/jog-check.mjs
import { AXES, sentDirection } from "../src/jog.ts";

let failed = 0;
const expect = (condition, message) => {
  if (!condition) {
    failed += 1;
    console.log(`  FAIL: ${message}`);
  }
};

const directions = Object.keys(AXES);
expect(directions.length === 8, "eight directions");
for (const direction of directions) {
  const [pan, tilt] = AXES[direction];
  // Without inversion the button sends itself.
  expect(sentDirection(direction, false, false) === direction, `${direction} changed without inversion`);
  // Each inversion flips only its own axis; both flip both.
  for (const [invertPan, invertTilt] of [[true, false], [false, true], [true, true]]) {
    const sent = sentDirection(direction, invertPan, invertTilt);
    const [sentPan, sentTilt] = AXES[sent];
    expect(sentPan === (invertPan ? -pan : pan) && sentTilt === (invertTilt ? -tilt : tilt), `${direction} with PAN ${invertPan} TILT ${invertTilt} sends ${sent}`);
  }
}
console.log("upLeft, PAN inverted:", sentDirection("upLeft", true, false), "· TILT inverted:", sentDirection("upLeft", false, true));
expect(sentDirection("upLeft", true, false) === "upRight" && sentDirection("upLeft", false, true) === "downLeft", "upLeft inversions");
expect(sentDirection("left", false, true) === "left" && sentDirection("up", true, false) === "up", "an inversion of the other axis moved a straight direction");

if (failed) {
  console.log(`jog check: ${failed} failed`);
  process.exit(1);
}
console.log("jog check: ok");
