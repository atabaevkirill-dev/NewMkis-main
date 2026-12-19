// Checks where one picture is laid over the other pane (thermal over CAM 01 or the reverse): axes on axes, scaled by
// the fields of view.
// node --experimental-strip-types scripts/overlay-check.mjs
import { normalizeOverlay, overlayBox, overlayRelation, wipeClip } from "../src/overlay.ts";

let failed = 0;
const expect = (condition, message) => {
  if (!condition) {
    failed += 1;
    console.log(`  FAIL: ${message}`);
  }
};
const near = (a, b) => Math.abs(a - b) < 1e-6;

// CAM 01 1920×1080 shown at half size from (10, 20); CAM 02 640×512 three times smaller in field of view.
const frame = { left: 10, top: 20, width: 960, height: 540 };
const k = 0.5;
const thermal = { width: 640, height: 512 };
const centred = overlayBox({ frame, k, baseAxis: { x: 960, y: 540 }, laid: thermal, laidAxis: { x: 320, y: 256 }, ratio: 3, offset: { dx: 0, dy: 0 } });
// Axes on axes: the thermal picture is centred on the optical axis, 1920×1536 video px = 960×768 CSS px.
expect(near(centred.width, 960) && near(centred.height, 768), `size ${centred.width}×${centred.height}`);
expect(near(centred.left + centred.width / 2, 10 + 480) && near(centred.top + centred.height / 2, 20 + 270), "centred on the optical axis");
// The thermal axis point lands on the optical axis point wherever the reticles are.
const moved = overlayBox({ frame, k, baseAxis: { x: 1000, y: 500 }, laid: thermal, laidAxis: { x: 300, y: 260 }, ratio: 3, offset: { dx: 0, dy: 0 } });
expect(near(moved.left + 300 * 3 * k, 10 + 1000 * k) && near(moved.top + 260 * 3 * k, 20 + 500 * k), "thermal axis on optical axis");
// The alignment's error moves it to where the pictures match.
const matched = overlayBox({ frame, k, baseAxis: { x: 960, y: 540 }, laid: thermal, laidAxis: { x: 320, y: 256 }, ratio: 3, offset: { dx: 12, dy: -8 } });
expect(near(matched.left - centred.left, 6) && near(matched.top - centred.top, -4), "error shifts by itself in CSS px");

// The other way round: the CAM 01 picture over the thermal pane (640×512 shown at 0.9 from (5, 7)).
const thermalFrame = { left: 5, top: 7, width: 576, height: 460.8 };
const k2 = 0.9;
const optical = { width: 1920, height: 1080 };
const opticalAxis = { x: 1000, y: 500 };
const thermalAxis = { x: 300, y: 260 };
const error = { dx: 12, dy: -8 };
for (const anchor of ["axes", "match"]) {
  const offset = anchor === "match" ? error : { dx: 0, dy: 0 };
  const there = overlayRelation("camera1", 3, offset);
  const back = overlayRelation("camera2", 3, offset);
  expect(near(there.ratio, 3) && near(back.ratio, 1 / 3), `${anchor}: ratios ${there.ratio} / ${back.ratio}`);
  const reverse = overlayBox({ frame: thermalFrame, k: k2, baseAxis: thermalAxis, laid: optical, laidAxis: opticalAxis, ...back });
  expect(near(reverse.width, 1920 / 3 * k2) && near(reverse.height, 1080 / 3 * k2), `${anchor}: reverse size ${reverse.width}×${reverse.height}`);
  // The optical point that matches the thermal axis lies on the thermal axis.
  const matchX = opticalAxis.x + offset.dx;
  const matchY = opticalAxis.y + offset.dy;
  expect(near(reverse.left + matchX / 3 * k2, thermalFrame.left + thermalAxis.x * k2) && near(reverse.top + matchY / 3 * k2, thermalFrame.top + thermalAxis.y * k2), `${anchor}: match point on the thermal axis`);
  // Both directions say the same: a thermal pixel laid on CAM 01 and that CAM 01 pixel laid back on the thermal pane meet.
  const forward = overlayBox({ frame, k, baseAxis: opticalAxis, laid: thermal, laidAxis: thermalAxis, ...there });
  const t = { x: 123, y: 401 };
  const o = { x: (forward.left - frame.left) / k + t.x * 3, y: (forward.top - frame.top) / k + t.y * 3 };
  const tBack = { x: (reverse.left - thermalFrame.left) / k2 + o.x / 3, y: (reverse.top - thermalFrame.top) / k2 + o.y / 3 };
  expect(near(tBack.x, t.x) && near(tBack.y, t.y), `${anchor}: round trip ${tBack.x}, ${tBack.y}`);
}

// The wipe line clips from the left of the box.
expect(wipeClip({ left: 100, top: 0, width: 200, height: 10 }, 200) === "inset(0 0 0 50.000%)", wipeClip({ left: 100, top: 0, width: 200, height: 10 }, 200));
expect(wipeClip({ left: 100, top: 0, width: 200, height: 10 }, 0) === "inset(0 0 0 0.000%)", "line left of the box shows it all");
expect(wipeClip({ left: 100, top: 0, width: 200, height: 10 }, 999) === "inset(0 0 0 100.000%)", "line right of the box hides it");

// Stored values: unknown modes fall back, numbers are kept in range.
const defaults = { enabled: false, target: "camera1", mode: "blend", anchor: "axes", opacity: 0.5, scale: 1, wipe: 0.5 };
const loaded = normalizeOverlay(defaults, { enabled: true, target: "camera3", mode: "xor", anchor: "match", opacity: 7, scale: -1, wipe: "x" });
expect(loaded.enabled === true && loaded.target === "camera1" && loaded.mode === "blend" && loaded.anchor === "match", JSON.stringify(loaded));
expect(loaded.opacity === 1 && loaded.scale === 0.2 && loaded.wipe === 0.5, JSON.stringify(loaded));
expect(normalizeOverlay(defaults, { target: "camera2" }).target === "camera2", "reverse target kept");
expect(JSON.stringify(normalizeOverlay(defaults, undefined)) === JSON.stringify(defaults), "missing → defaults");

if (failed) {
  console.log(`overlay check: ${failed} failed`);
  process.exit(1);
}
console.log("overlay check: ok");
