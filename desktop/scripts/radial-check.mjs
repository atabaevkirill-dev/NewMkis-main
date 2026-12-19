// Checks the right-button ring: which place a drag points at, where the buttons sit, the ring kept inside the pane.
// node --experimental-strip-types scripts/radial-check.mjs
import {
  clampCentre,
  cycleOption,
  DEAD_ZONE,
  knobFraction,
  knobNudge,
  knobPointer,
  knobValue,
  RADIAL_MARGIN,
  radialSlot,
  RING_INNER,
  RING_RADIUS,
  ringOuter,
  slotOffset,
  snapValue,
  wedgePath,
} from "../src/radial.ts";

let failed = 0;
const expect = (condition, message) => {
  if (!condition) {
    failed += 1;
    console.log(`  FAIL: ${message}`);
  }
};

// Screen directions (y grows downwards) to places 0…7 clockwise from the top.
const directions = [
  ["up", 0, -40, 0],
  ["up-right", 30, -30, 1],
  ["right", 40, 0, 2],
  ["down-right", 30, 30, 3],
  ["down", 0, 40, 4],
  ["down-left", -30, 30, 5],
  ["left", -40, 0, 6],
  ["up-left", -30, -30, 7],
];
for (const [name, dx, dy, slot] of directions) expect(radialSlot(dx, dy) === slot, `${name} → ${radialSlot(dx, dy)}, expected ${slot}`);
// Inside the dead zone nothing is picked; just outside the nearest place is.
expect(radialSlot(DEAD_ZONE - 1, 0) === null, "inside the dead zone picks nothing");
expect(radialSlot(0, 0) === null, "the centre picks nothing");
expect(radialSlot(DEAD_ZONE, 0) === 2, "the edge of the dead zone picks");
// Boundaries: 22° off up is still up, 23° is up-right; a little left of up wraps to place 0, not 8.
const at = (degrees) => radialSlot(Math.sin((degrees * Math.PI) / 180) * 50, -Math.cos((degrees * Math.PI) / 180) * 50);
expect(at(22) === 0 && at(23) === 1, `22°/23° → ${at(22)}/${at(23)}`);
expect(at(-10) === 0 && at(-30) === 7 && at(350) === 0, `−10°/−30°/350° → ${at(-10)}/${at(-30)}/${at(350)}`);
// Buttons sit on the ring in the same directions.
for (const [name, , , slot] of directions) {
  const { x, y } = slotOffset(slot);
  expect(Math.abs(Math.hypot(x, y) - RING_RADIUS) < 1, `${name} button off the ring`);
  expect(radialSlot(x, y) === slot, `${name} button sits at place ${radialSlot(x, y)}`);
}
console.log("buttons:", directions.map(([name, , , slot]) => `${name} ${JSON.stringify(slotOffset(slot))}`).join(", "));
// The ring is moved inside the pane; a pane too small for it keeps its middle.
const pane = { width: 800, height: 600 };
expect(JSON.stringify(clampCentre({ x: 400, y: 300 }, pane)) === JSON.stringify({ x: 400, y: 300 }), "a centre in the middle stays");
const corner = clampCentre({ x: 3, y: 590 }, pane);
expect(corner.x === RADIAL_MARGIN.x && corner.y === 600 - RADIAL_MARGIN.bottom, `a corner press moves to ${JSON.stringify(corner)}`);
// The widest dial fits inside the margins.
expect(ringOuter(12) <= RADIAL_MARGIN.x && ringOuter(12) <= RADIAL_MARGIN.top, "the widest dial fits the margins");
expect(ringOuter(8) < ringOuter(10) && ringOuter(10) < ringOuter(12), "rings with more items are wider");

// Segments: their middle points where a gesture picks them, for every ring size.
const parse = (path) => path.match(/-?\d+(\.\d+)?/g).map(Number);
for (const slots of [3, 8, 12]) {
  for (let slot = 0; slot < slots; slot += 1) {
    const path = wedgePath(slot, slots, RING_INNER, ringOuter(slots), 3, 0);
    const numbers = parse(path);
    // M x y A rx ry 0 large 1 x y L x y A … : the first point lies on the outer edge.
    const [x, y] = numbers;
    expect(Math.abs(Math.hypot(x, y) - ringOuter(slots)) < 0.05, `segment ${slot}/${slots} starts on the outer edge`);
    const middle = slotOffset(slot, (RING_INNER + ringOuter(slots)) / 2, slots);
    expect(radialSlot(middle.x, middle.y, slots) === slot, `segment ${slot}/${slots} middle picks itself`);
  }
}
// Neighbouring segments leave the same gap at the inner and the outer edge.
{
  const outer = ringOuter(8);
  const [ax, ay] = parse(wedgePath(0, 8, RING_INNER, outer, 3, 0)).slice(7, 9);
  const [bx, by] = parse(wedgePath(1, 8, RING_INNER, outer, 3, 0)).slice(0, 2);
  expect(Math.abs(Math.hypot(ax - bx, ay - by) - 3) < 0.1, `outer gap ${Math.hypot(ax - bx, ay - by).toFixed(2)} px`);
}

// The knob: 270° open at the bottom; values snap to their step; a log scale for wide ranges.
const linear = { min: 0, max: 100, step: 1 };
expect(knobFraction(0, linear) === 0 && knobFraction(100, linear) === 1 && knobFraction(50, linear) === 0.5, "linear fractions");
expect(knobValue(0.5, linear) === 50 && knobValue(-1, linear) === 0 && knobValue(2, linear) === 100, "linear values clamp");
const wide = { min: 4, max: 2000, step: 1, curve: "log" };
expect(Math.abs(knobFraction(Math.sqrt(4 * 2000), wide) - 0.5) < 0.01, "log middle is the geometric mean");
expect(knobValue(0, wide) === 4 && knobValue(1, wide) === 2000, "log ends");
expect(knobValue(knobFraction(240, wide), wide) === 240, "log round trip");
expect(snapValue(0.123, { min: 0.01, max: 25, step: 0.01 }) === 0.12, "snaps to 0.01");
expect(snapValue(7.77, { min: 0.5, max: 50, step: 0.5 }) === 8, "snaps to 0.5");
// Pointer around the knob: top is the middle, the gap at the bottom goes to the nearer end.
expect(Math.abs(knobPointer(0, -50) - 0.5) < 1e-9, "top of the knob is the middle");
expect(Math.abs(knobPointer(-50, 0) - (45 / 270)) < 1e-9, "left is 45° along");
expect(knobPointer(-5, 50) === 0 && knobPointer(5, 50) === 1, "the gap goes to the nearer end");
// The wheel: a step (×10 with Shift); on a log scale an even turn, at least one step.
expect(knobNudge(50, 1, linear) === 51 && knobNudge(50, -1, linear, true) === 40 && knobNudge(100, 1, linear) === 100, "linear nudges");
const lens = { min: 0.01, max: 25, step: 0.01, curve: "log" };
expect(knobNudge(0.01, 1, lens) > 0.01, "a log nudge at the low end moves");
expect(knobNudge(10, 1, lens) > 10 && knobNudge(10, -1, lens) < 10, "log nudges both ways");
// Choices go round.
expect(cycleOption(["a", "b", "c"], "c", 1) === "a" && cycleOption(["a", "b", "c"], "a", -1) === "c" && cycleOption(["a", "b"], "x", 1) === "a", "choices cycle");
const tiny = clampCentre({ x: 10, y: 10 }, { width: 120, height: 100 });
expect(tiny.x === 60 && tiny.y === 50, `tiny pane → ${JSON.stringify(tiny)}`);

if (failed) {
  console.log(`radial check: ${failed} failed`);
  process.exit(1);
}
console.log("radial check: ok");
