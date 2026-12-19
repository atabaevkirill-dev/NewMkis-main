// Checks the geometry of the cropped picture and of the guide lines, and how a stored config keeps them.
// node --experimental-strip-types scripts/frame-check.mjs
import { MAX_GUIDES, addGuide, addThirds, aspectLabel, cropClip, cropRect, cropToAspect, frameLayout, guidesOn, keptSize, nextGuidePosition, normalizeCrop, normalizeGuides } from "../src/frame.ts";

let failed = 0;
const expect = (condition, message) => {
  if (!condition) {
    failed += 1;
    console.log(`  FAIL: ${message}`);
  }
};
const near = (a, b, epsilon = 1e-6) => Math.abs(a - b) <= epsilon;

// ---- the picture in its pane
{
  const pane = { width: 800, height: 600 };
  const hd = { width: 1920, height: 1080 };
  // Without a crop it is object-fit: contain: full width, bars above and below.
  const whole = frameLayout(pane, hd, { width: 1, height: 1 });
  expect(near(whole.scale, 800 / 1920) && near(whole.view.width, 800) && near(whole.view.top, (600 - 450) / 2), "uncropped picture is not fitted like contain");
  expect(near(whole.canvas.width, whole.view.width) && near(whole.canvas.left, whole.view.left), "uncropped: canvas and view differ");

  // Cropped to the thermal proportions (640×512 = 5:4): 1350×1080 kept, fitted to the pane height.
  const crop = cropToAspect(hd, 640 / 512);
  expect(near(crop.width, 0.703125) && crop.height === 1, `crop to 5:4 is ${JSON.stringify(crop)}`);
  expect(keptSize(hd, crop) === "1350×1080", `kept size ${keptSize(hd, crop)}`);
  const layout = frameLayout(pane, hd, crop);
  console.log("1920×1080 cropped to 5:4 in 800×600:", JSON.stringify(layout));
  expect(near(layout.view.width / layout.view.height, 1.25), "the view does not have the 5:4 proportions");
  expect(near(layout.view.width, 750) && near(layout.view.height, 600), "the kept part does not fill the pane height");
  // The whole frame sits around it, the cut-off part outside the view, centres together.
  expect(near(layout.canvas.width, 1920 * layout.scale) && near(layout.canvas.height, 600), "the canvas is not the whole frame at the view's scale");
  expect(near(layout.canvas.left + layout.canvas.width / 2, 400) && near(layout.view.left + layout.view.width / 2, 400), "the centres moved: the reticles would no longer mark the frame centre");
  // The clip hides exactly the part outside the view.
  const kept = layout.canvas.width * (1 - 2 * ((1 - crop.width) / 2));
  expect(near(kept, layout.view.width), "the clip does not match the view");
  expect(cropClip(crop) === `inset(0% ${((1 - crop.width) / 2) * 100}%)`, `clip ${cropClip(crop)}`);
  // The alignment reads its scale from the canvas box (min of both axes): it must be the view's scale.
  expect(near(Math.min(layout.canvas.width / 1920, layout.canvas.height / 1080), layout.scale), "the canvas box gives the alignment another scale");

  // A narrow picture cropped in height.
  const tall = cropToAspect({ width: 640, height: 512 }, 16 / 9);
  expect(tall.width === 1 && near(tall.height, (640 / 512) / (16 / 9)), `5:4 cropped to 16:9 is ${JSON.stringify(tall)}`);
  const rect = cropRect({ width: 1000, height: 500 }, { width: 0.5, height: 0.8 });
  expect(near(rect.left, 250) && near(rect.top, 50) && near(rect.width, 500) && near(rect.height, 400), `crop rect ${JSON.stringify(rect)}`);
  expect(frameLayout({ width: 0, height: 0 }, hd, crop) === null && frameLayout(pane, { width: 0, height: 0 }, crop) === null, "a pane without size has a layout");
  expect(aspectLabel(1350, 1080) === "5:4" && aspectLabel(1920, 1080) === "16:9" && aspectLabel(1024, 768) === "4:3" && aspectLabel(1000, 700) === "1.429", "aspect labels");
}

// ---- guide lines
{
  // Repeated presses fill the picture evenly: ½, then ¼ and ¾, then the eighths.
  let lines = [];
  const placed = [];
  for (let index = 0; index < 4; index += 1) {
    lines = addGuide(lines, "h");
    placed.push(lines[lines.length - 1].at);
  }
  console.log("horizontal lines placed:", placed.join(", "));
  expect(placed.join() === [0.5, 0.25, 0.75, 0.125].join(), `positions ${placed.join()}`);
  // The other axis is independent.
  expect(nextGuidePosition(lines, "v") === 0.5, "a vertical line does not start in the middle");
  // Thirds are added once, without duplicates.
  const thirds = addThirds([]);
  expect(thirds.length === 4 && addThirds(thirds).length === 4, "thirds duplicated");
  // At most MAX_GUIDES.
  let many = [];
  for (let index = 0; index < MAX_GUIDES; index += 1) many = addGuide(many, index % 2 ? "v" : "h");
  expect(many.length === MAX_GUIDES && addGuide(many, "h") === null && addThirds(many).length === MAX_GUIDES, "more lines than allowed");
  const guides = { enabled: true, panes: "camera2", color: "#ffffff", opacity: 1, lines: thirds };
  expect(guidesOn(guides, "camera2") && !guidesOn(guides, "camera1"), "pane choice ignored");
  expect(!guidesOn({ ...guides, panes: "both", lines: [] }, "camera1") && !guidesOn({ ...guides, enabled: false }, "camera2"), "lines shown while off or empty");
}

// ---- stored config (what migrateConfig keeps of it)
{
  const defaults = { enabled: false, panes: "both", color: "#22d3ee", opacity: 0.85, lines: [] };
  // A config from before this version has neither: defaults appear.
  expect(JSON.stringify(normalizeCrop(undefined)) === JSON.stringify({ width: 1, height: 1 }), "missing crop is not «no crop»");
  expect(JSON.stringify(normalizeGuides(defaults, undefined)) === JSON.stringify(defaults), "missing guides are not the defaults");
  // Damaged values are repaired, good ones kept.
  expect(JSON.stringify(normalizeCrop({ width: 0.7, height: 5 })) === JSON.stringify({ width: 0.7, height: 1 }), "crop over 100 %");
  expect(JSON.stringify(normalizeCrop({ width: -1, height: "0.5" })) === JSON.stringify({ width: 0.1, height: 1 }), "negative or text crop");
  const stored = normalizeGuides(defaults, {
    enabled: true,
    panes: "nowhere",
    color: "red",
    opacity: 7,
    lines: [{ axis: "h", at: 0.4 }, { axis: "x", at: 0.2 }, { axis: "v", at: 2 }, null, { axis: "v", at: "0.3" }, ...Array.from({ length: 20 }, () => ({ axis: "h", at: 0.5 }))],
  });
  expect(stored.enabled && stored.panes === "both" && stored.color === "#22d3ee" && stored.opacity === 1, `guides ${JSON.stringify({ ...stored, lines: undefined })}`);
  expect(stored.lines.length === MAX_GUIDES && stored.lines[0].at === 0.4 && stored.lines[1].axis === "v" && stored.lines[1].at === 1, `lines ${JSON.stringify(stored.lines.slice(0, 3))}`);
  expect(normalizeGuides(defaults, { panes: "camera1", color: "#FF0000" }).panes === "camera1", "a valid pane choice was dropped");
}

if (failed) {
  console.log(`frame check: ${failed} failed`);
  process.exit(1);
}
console.log("frame check: ok");
