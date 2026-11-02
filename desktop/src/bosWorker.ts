import { BosEngine, type BosRequest, type BosResponse } from "./bos";

/**
 * Schlieren worker: takes decoded frames of the thermal camera (transferred VideoFrames), reads their
 * pixels on an OffscreenCanvas and answers with the schlieren picture, so the page only draws it.
 */
const engine = new BosEngine();
let canvas: OffscreenCanvas | null = null;
let context: OffscreenCanvasRenderingContext2D | null = null;

const reply = (message: BosResponse, transfer: Transferable[] = []) => self.postMessage(message, { transfer });

self.onmessage = (event: MessageEvent<BosRequest>) => {
  const message = event.data;
  if (message.kind === "reset") return engine.reset();
  if (message.kind === "recycle") return engine.recycle(message.picture);
  const { frame, settings } = message;
  let pixels: Uint8ClampedArray;
  const width = frame.displayWidth;
  const height = frame.displayHeight;
  try {
    if (!canvas || canvas.width !== width || canvas.height !== height) {
      canvas = new OffscreenCanvas(width, height);
      context = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!context) throw new Error("OffscreenCanvas 2D недоступен");
    context.drawImage(frame, 0, 0);
    pixels = context.getImageData(0, 0, width, height).data;
  } catch (error) {
    return reply({ kind: "error", message: String(error) });
  } finally {
    // The decoder may need the frame back: release it before the long part.
    frame.close();
  }
  const result = engine.process(pixels, width, height, settings);
  reply({ kind: "picture", width, height, ...result }, result.picture ? [result.picture.buffer] : []);
};
