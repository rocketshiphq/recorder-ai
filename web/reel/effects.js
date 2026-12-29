// Camera background effects (blur / virtual background), the browser counterpart of the Mac
// app's CameraEffects (Vision person segmentation). MediaPipe's selfie segmenter (vendored,
// runs locally in WebAssembly/WebGL) gives a per-pixel person mask; the person is drawn sharp
// over a blurred camera frame or over the background image. Frames are read with
// MediaStreamTrackProcessor and written with MediaStreamTrackGenerator, so processing keeps
// running when the tab is in the background.

const VENDOR = new URL("../vendor/mediapipe/", import.meta.url).href;
let segmenterPromise = null;

async function segmenter() {
  if (!segmenterPromise) {
    segmenterPromise = (async () => {
      const { FilesetResolver, ImageSegmenter } = await import(VENDOR + "vision_bundle.mjs");
      const fileset = await FilesetResolver.forVisionTasks(VENDOR + "wasm");
      const make = (delegate) => ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: VENDOR + "selfie_segmenter.tflite", delegate },
        runningMode: "VIDEO", outputCategoryMask: false, outputConfidenceMasks: true,
      });
      // Software WebGL can initialize successfully but stall audio delivery
      // on every mask readback. Prefer the CPU delegate on those devices.
      try {
        const gl = new OffscreenCanvas(1, 1).getContext("webgl2", { failIfMajorPerformanceCaveat: true });
        if (gl) {
          gl.getExtension("WEBGL_lose_context")?.loseContext();
          return await make("GPU");
        }
      } catch { /* GPU initialization failed. */ }
      return make("CPU");
    })();
    segmenterPromise.catch(() => { segmenterPromise = null; });
  }
  return segmenterPromise;
}

export function effectsSupported() {
  return typeof MediaStreamTrackProcessor === "function" && typeof MediaStreamTrackGenerator === "function" && typeof OffscreenCanvas === "function";
}

/** Reel's built-in virtual background (used when no image is chosen). */
function gradient(ctx, w, h) {
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#1d2b64"); g.addColorStop(0.55, "#4b3f8f"); g.addColorStop(1, "#f8836a");
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
}

/**
 * Wraps a camera track. Returns {track, setMode(mode, image), stop()}; mode "none" passes frames
 * through unchanged. `image` is an ImageBitmap for the virtual background (optional); `size` is the
 * processing/output size.
 */
export async function createCameraEffect(cameraTrack, mode, image = null, size = { width: 640, height: 360 }) {
  const seg = await segmenter();
  const processor = new MediaStreamTrackProcessor({ track: cameraTrack });
  const generator = new MediaStreamTrackGenerator({ kind: "video" });
  const reader = processor.readable.getReader();
  const writer = generator.writable.getWriter();
  const W = size.width, H = size.height;      // 640x360 is plenty for the bubble; camera-only uses the camera size
  const frameC = new OffscreenCanvas(W, H), fctx = frameC.getContext("2d", { willReadFrequently: false });
  // Keep the foreground at capture resolution. Reading back a full 720p
  // segmentation mask and blurring that many pixels can starve microphone
  // delivery on software-rendered browsers.
  const scale = Math.min(1, 320 / Math.max(W, H));
  const w = Math.max(1, Math.round(W * scale)), h = Math.max(1, Math.round(H * scale));
  const small = new OffscreenCanvas(w, h), sctx = small.getContext("2d");
  const maskC = new OffscreenCanvas(w, h), mctx = maskC.getContext("2d");
  const outC = new OffscreenCanvas(W, H), octx = outC.getContext("2d");
  const maskImage = new ImageData(w, h);
  let current = mode, bg = image, stopped = false, lastTs = -1;

  function stop() {
    if (stopped) return;
    stopped = true;
    reader.cancel().catch(() => {});
    try { generator.stop(); } catch {}
  }

  async function writeFrame(output) {
    // A rejected write can leave the frame owned by the producer. A stopped
    // track cannot accept a fallback frame either.
    try { await writer.write(output); }
    catch { stop(); }
    finally { output.close(); }
  }

  (async () => {
    while (!stopped) {
      let r;
      try { r = await reader.read(); } catch { break; }
      if (r.done) break;
      const frame = r.value, started = performance.now();
      try {
        if (current === "none") { await writeFrame(frame.clone()); continue; }
        // Cover-crop to the processing size.
        const sw = frame.displayWidth, sh = frame.displayHeight, s = Math.max(W / sw, H / sh);
        const cw = W / s, ch = H / s;
        fctx.drawImage(frame, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, W, H);
        let ts = Math.round(frame.timestamp / 1000);
        if (ts <= lastTs) ts = lastTs + 1;
        lastTs = ts;
        sctx.drawImage(frameC, 0, 0, w, h);
        const result = seg.segmentForVideo(small, ts);
        try {
          const a = result.confidenceMasks?.[0]?.getAsFloat32Array(), px = maskImage.data;
          // A missing mask must not reuse the previous foreground.
          if (a?.length !== w * h) px.fill(0);
          else for (let i = 0, j = 3; i < a.length; i++, j += 4) px[j] = a[i] * 255;
        } finally { result.close?.(); }
        // Blur on the small canvas, scaling the radius and overscan with it.
        if (current === "blur") {
          const pad = 20 * scale;
          mctx.clearRect(0, 0, w, h);
          mctx.filter = `blur(${14 * scale}px)`;
          try { mctx.drawImage(small, -pad, -pad, w + 2 * pad, h + 2 * pad); }
          finally { mctx.filter = "none"; }
          octx.drawImage(maskC, 0, 0, W, H);
        } else {
          // Transparent images must not retain pixels from the previous frame.
          gradient(octx, W, H);
          if (bg) {
            const k = Math.max(W / bg.width, H / bg.height);
            octx.drawImage(bg, (W - bg.width * k) / 2, (H - bg.height * k) / 2, bg.width * k, bg.height * k);
          }
        }
        // Apply the upscaled mask to the original, sharp camera frame.
        mctx.putImageData(maskImage, 0, 0);
        fctx.save();
        fctx.globalCompositeOperation = "destination-in";
        try { fctx.drawImage(maskC, 0, 0, W, H); } finally { fctx.restore(); }
        octx.drawImage(frameC, 0, 0);
        await writeFrame(new VideoFrame(outC, { timestamp: frame.timestamp }));
      } catch {
        // Keep the track alive without exposing the raw background on failure.
        try {
          gradient(octx, W, H);
          await writeFrame(new VideoFrame(outC, { timestamp: frame.timestamp }));
        } catch { stop(); }
      } finally { frame.close(); }
      // Buffered camera reads can keep resolving as microtasks after slow
      // segmentation. Give audio delivery a turn before taking the next frame.
      if (!stopped && performance.now() - started > 16) await globalThis.scheduler?.yield?.();
    }
  })();

  return {
    track: generator,
    setMode(m, img) { current = m; if (img !== undefined) bg = img; },
    stop,
  };
}

/** Warm up the model (download + compile) before recording starts. */
export function preloadEffects() { return segmenter().then(() => true, () => false); }
