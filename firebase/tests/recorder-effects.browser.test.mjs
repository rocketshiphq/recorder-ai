import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright";

async function cameraPage(t) {
  const browser = await chromium.launch({ channel: process.env.REEL_BROWSER || "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const effects = await readFile(new URL("../../web/reel/effects.js", import.meta.url));
  await page.route("http://localhost/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: "<title>Camera mask</title>" });
    if (path === "/reel/effects.js") return route.fulfill({ contentType: "text/javascript", body: effects });
    if (path !== "/vendor/mediapipe/vision_bundle.mjs") return route.abort();
    return route.fulfill({ contentType: "text/javascript", body: `
      export const FilesetResolver = { forVisionTasks() {} };
      export const ImageSegmenter = { createFromOptions: (_, { baseOptions }) => {
        globalThis.selectedDelegate = baseOptions.delegate;
        return { segmentForVideo({ width, height }, ts) {
          if (ts === 2) return {};
          if (ts === 3) throw new Error("segmentation failed");
          const pixels = new Float32Array(width * height).fill(1);
          return { confidenceMasks: [{ getAsFloat32Array: () => pixels }] };
        } };
      } };` });
  });
  await page.goto("http://localhost/");
  return page;
}

test("a lost camera mask never exposes the previous foreground or raw frame", { timeout: 30000 }, async t => {
  const page = await cameraPage(t);
  const { red, delegate } = await page.evaluate(async () => {
    const getContext = OffscreenCanvas.prototype.getContext;
    OffscreenCanvas.prototype.getContext = function (type, options) {
      if (type === "webgl2" && options?.failIfMajorPerformanceCaveat) return null;
      return getContext.call(this, type, options);
    };
    const { createCameraEffect } = await import("/reel/effects.js");
    const source = new MediaStreamTrackGenerator({ kind: "video" });
    const writer = source.writable.getWriter();
    const transparent = await createImageBitmap(new ImageData(1, 1));
    const effect = await createCameraEffect(source, "image", transparent);
    const reader = new MediaStreamTrackProcessor({ track: effect.track }).readable.getReader();
    const canvas = new OffscreenCanvas(640, 360), ctx = canvas.getContext("2d");
    const samples = [];
    try {
      for (const ts of [1, 2, 3, 4]) {
        ctx.fillStyle = "red";
        ctx.fillRect(0, 0, 640, 360);
        await writer.write(new VideoFrame(canvas, { timestamp: ts * 1000 }));
        const { value } = await reader.read();
        ctx.drawImage(value, 0, 0);
        value.close();
        const [r, g, b] = ctx.getImageData(320, 180, 1, 1).data;
        samples.push(r > 240 && g < 15 && b < 15);
      }
    } finally { effect.stop(); source.stop(); transparent.close(); }
    return { red: samples, delegate: globalThis.selectedDelegate };
  });
  assert.equal(delegate, "CPU");
  assert.deepEqual(red, [true, false, false, true]);
});

test("a rejected camera write closes the output frame without retrying a stopped track", { timeout: 30000 }, async t => {
  const page = await cameraPage(t);
  const results = await page.evaluate(async () => {
    const { createCameraEffect } = await import("/reel/effects.js");
    const canvas = new OffscreenCanvas(640, 360);
    canvas.getContext("2d").fillRect(0, 0, 640, 360);
    const results = [];
    for (const [mode, timestamp] of [["none", 1000], ["blur", 1000], ["image", 3000]]) {
      const input = new VideoFrame(canvas, { timestamp });
      const outputs = [];
      const finished = new Promise(resolve => {
        const close = input.close.bind(input);
        input.close = () => { close(); resolve(); };
      });
      const reader = { read: async () => ({ value: input }), cancel: async () => {} };
      const writer = { write: async frame => { outputs.push(frame); throw new Error("track stopped"); } };
      window.MediaStreamTrackProcessor = class { readable = { getReader: () => reader }; };
      window.MediaStreamTrackGenerator = class { writable = { getWriter: () => writer }; stop() {} };
      const effect = await createCameraEffect(null, mode);
      await finished;
      effect.stop();
      results.push(outputs.map(frame => frame.format));
      outputs.forEach(frame => frame.close());
    }
    return results;
  });
  assert.deepEqual(results, [[null], [null], [null]]);
});
