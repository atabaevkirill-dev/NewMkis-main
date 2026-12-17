// Synthetic scenes with a known answer, shared by registration-check.mjs and alignment-check.mjs.

/** A small deterministic random generator, so that every run sees the same scenes. */
export function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** A world made of rectangles, lines and discs on a textured floor. */
export function makeWorld(seed, width = 2400, height = 1800) {
  const rnd = random(seed);
  const data = new Float32Array(width * height);
  for (let i = 0; i < data.length; i += 1) data[i] = 110 + 20 * rnd();
  const paint = (x, y, value) => {
    if (x >= 0 && y >= 0 && x < width && y < height) data[y * width + x] = value;
  };
  for (let n = 0; n < 70; n += 1) {
    const x0 = Math.floor(rnd() * width), y0 = Math.floor(rnd() * height);
    const w = 20 + Math.floor(rnd() * 220), h = 20 + Math.floor(rnd() * 180);
    const value = rnd() * 255;
    for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) paint(x, y, value);
  }
  for (let n = 0; n < 50; n += 1) {
    const x0 = rnd() * width, y0 = rnd() * height, angle = rnd() * Math.PI, length = 60 + rnd() * 400, value = rnd() * 255;
    for (let t = 0; t < length; t += 0.5) for (let w = 0; w < 3; w += 1) paint(Math.round(x0 + t * Math.cos(angle)) + w, Math.round(y0 + t * Math.sin(angle)), value);
  }
  for (let n = 0; n < 40; n += 1) {
    const cx = rnd() * width, cy = rnd() * height, radius = 10 + rnd() * 80, value = rnd() * 255;
    for (let y = Math.floor(cy - radius); y <= cy + radius; y += 1) for (let x = Math.floor(cx - radius); x <= cx + radius; x += 1) if ((x - cx) ** 2 + (y - cy) ** 2 <= radius * radius) paint(x, y, value);
  }
  return { width, height, data };
}

function sample(world, x, y) {
  const x0 = Math.max(0, Math.min(world.width - 2, Math.floor(x))), y0 = Math.max(0, Math.min(world.height - 2, Math.floor(y)));
  const tx = Math.max(0, Math.min(1, x - x0)), ty = Math.max(0, Math.min(1, y - y0));
  const i = y0 * world.width + x0;
  return world.data[i] * (1 - tx) * (1 - ty) + world.data[i + 1] * tx * (1 - ty) + world.data[i + world.width] * (1 - tx) * ty + world.data[i + world.width + 1] * tx * ty;
}

/** A camera looking at the world: `pitch` world pixels per picture pixel, centre at (cx, cy); returns RGBA like a canvas. */
export function shoot(world, width, height, cx, cy, pitch, look, rnd) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      // Average a few samples across the pixel: a pixel is an area, not a point.
      let sum = 0;
      const taps = 3;
      for (let j = 0; j < taps; j += 1) for (let i = 0; i < taps; i += 1) sum += sample(world, cx + (x + (i + 0.5) / taps - width / 2) * pitch, cy + (y + (j + 0.5) / taps - height / 2) * pitch);
      let value = look(sum / (taps * taps), x, y) + (rnd() - 0.5) * look.noise;
      value = Math.max(0, Math.min(255, value));
      const o = (y * width + x) * 4;
      rgba[o] = rgba[o + 1] = rgba[o + 2] = value;
      rgba[o + 3] = 255;
    }
  }
  return rgba;
}

export const optical = Object.assign((v) => 255 * Math.pow(v / 255, 0.8), { noise: 6 });
// Thermal: contrast reversed in part, softer, noisier, a different tone curve.
export const thermal = Object.assign((v) => 255 - 0.7 * v, { noise: 14 });

export const OPTICAL = { width: 1280, height: 720 };
export const THERMAL = { width: 640, height: 512 };
