// Capture session (main thread): screen/window/tab via getDisplayMedia (with system or tab
// audio where the browser offers it), camera, microphone, a Web Audio mix of mic + system audio
// into one stereo 48 kHz track (as the Mac app and Loom mix them), and the encoder worker.
import * as C from "./core.js?v=20261207-audio-holdback";

export function captureSupported() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) && typeof VideoEncoder === "function" &&
    typeof AudioEncoder === "function" && typeof MediaStreamTrackProcessor === "function" && typeof Worker === "function";
}

/** Screen, window or tab chosen in the browser's picker. */
export async function pickDisplay(settings, { tabOnly = false, windowOnly = false } = {}) {
  const wantsSystem = C.usesSystem(settings.audio);
  const [w, h] = C.QUALITY.p2160;
  const video = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: settings.fps, max: settings.fps }, cursor: settings.showCursor === false ? "never" : "always" };
  if (tabOnly) video.displaySurface = "browser";
  if (windowOnly) video.displaySurface = "window";
  let controller;
  if ((tabOnly || windowOnly || settings.mode === "area") && typeof CaptureController === "function") {
    try {
      const candidate = new CaptureController();
      // Focus the chosen window or tab. Area capture needs its crop preview in the recorder.
      candidate.setFocusBehavior(tabOnly || windowOnly ? "focus-captured-surface" : "focus-capturing-application");
      controller = candidate;
    } catch { /* This browser can still show the preview when Reel is brought forward. */ }
  }
  return navigator.mediaDevices.getDisplayMedia({
    ...(controller && { controller }),
    video,
    audio: wantsSystem ? { suppressLocalAudioPlayback: false, echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
    // This hint can preselect sound where supported. The picker still owns consent.
    ...(wantsSystem && !tabOnly && ["screen", "window"].includes(settings.mode) && { audioSelection: "preferred" }),
    systemAudio: wantsSystem && !tabOnly && !windowOnly ? "include" : "exclude",
    ...(windowOnly && { windowAudio: wantsSystem ? "window" : "exclude" }),
    selfBrowserSurface: "exclude",
    surfaceSwitching: tabOnly || windowOnly || settings.mode === "area" ? "exclude" : "include",
    monitorTypeSurfaces: tabOnly || windowOnly ? "exclude" : "include",
  });
}

export async function openCamera(deviceId) {
  return navigator.mediaDevices.getUserMedia({
    video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  });
}
export async function openMic(deviceId, noiseSuppression = true) {
  return navigator.mediaDevices.getUserMedia({
    audio: { deviceId: deviceId ? { exact: deviceId } : undefined, echoCancellation: true, noiseSuppression, autoGainControl: true },
  });
}

/** Saved device if still present, else the system default (first), skipping iPhone/iPad Continuity devices (DeviceDefaults). */
export function pickDevice(devices, savedID) {
  if (savedID) { const d = devices.find((x) => x.deviceId === savedID); if (d) return d; }
  const notPhone = devices.filter((d) => !/iphone|ipad/i.test(d.label));
  return notPhone.find((d) => d.deviceId === "default") || notPhone[0] || devices[0] || null;
}

function trackProcessor(track, source, options = {}) {
  const stoppedMessage = source === "camera"
    ? "The camera stopped just before recording could start. Check your camera and try again."
    : source === "audio"
      ? "Audio input stopped just before recording could start. Check your microphone or shared audio and try again."
      : "Screen sharing stopped just before recording could start. Choose your screen, window or tab again.";
  if (track.readyState !== "live") throw new Error(stoppedMessage);
  try {
    return new MediaStreamTrackProcessor({ track, ...options });
  } catch (error) {
    // A picker can hand back a live track that ends immediately after our last
    // health check. Chromium otherwise exposes a low-level constructor error.
    if (track.readyState !== "live") throw new Error(stoppedMessage, { cause: error });
    throw error;
  }
}

/** Recorded mode from the picked surface (Swift CaptureMode: screen/window/area/camera). */
export function modeForSurface(surface) { return surface === "monitor" ? "screen" : "window"; }

export class CaptureSession {
  /**
   * display: MediaStream|null, camera: MediaStreamTrack|null (possibly processed), mic: MediaStream|null.
   * displaySize: optional dimensions measured from a display video frame.
   * composite: draw the camera bubble into the video (window/tab capture or no bubble window).
   */
  constructor({ settings, display, displaySize, trackAudioHoldback, camera, mic, composite, region, events }) {
    Object.assign(this, { settings, display, displaySize, trackAudioHoldback, camera, mic, composite, region, events });
    this.worker = null; this.audioCtx = null; this.size = null; this.phase = "idle"; this.elapsed = 0;
    this.pauseID = 0; this.confirmedPauseID = 0;
    this.doneWaiter = null; this.readyWaiter = null; this.info = null;
    this.audioReader = null; this.audioPump = null; this.audioPendingFrames = 0;
  }

  outputSize() {
    if (this.region) {
      const { sourceWidth, sourceHeight } = this.region;
      const rect = C.frameRegion(this.region, sourceWidth, sourceHeight);
      if (!rect) throw new Error("Select a valid recording area.");
      return C.outputSize(rect.width, rect.height, this.settings.quality);
    }
    if (this.display) {
      const s = this.displaySize ?? this.display.getVideoTracks()[0].getSettings();
      return C.outputSize(s.width || 1920, s.height || 1080, this.settings.quality);
    }
    const s = this.camera.getSettings();
    return C.outputSize(s.width || 1280, s.height || 720, this.settings.quality);
  }

  assertVideoSourcesLive() {
    if (this.display && this.display.getVideoTracks()[0]?.readyState !== "live") {
      throw new Error("Screen sharing stopped. Choose your screen, window or tab again.");
    }
    if (this.camera && this.camera.readyState !== "live") {
      throw new Error("The camera stopped. Check your camera connection and try again.");
    }
  }

  /** Builds the audio mix and starts the worker's encoders (before the countdown ends). */
  async prepare() {
    this.assertVideoSourcesLive();
    this.size = this.outputSize();
    const { width, height } = this.size;
    const fps = this.settings.fps;
    const sources = [];
    if (this.mic && this.mic.getAudioTracks().length) sources.push(this.mic);
    const sys = this.display && this.display.getAudioTracks()[0];
    if (sys && C.usesSystem(this.settings.audio)) sources.push(new MediaStream([sys]));
    let audioTrack = null;
    if (sources.length && this.settings.audio !== "none") {
      this.audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: "interactive" });
      await this.audioCtx.resume().catch(() => {});
      const dest = this.audioCtx.createMediaStreamDestination();
      dest.channelCount = 2;
      this.audioDestination = dest;
      for (const s of sources) {
        const node = this.audioCtx.createMediaStreamSource(s);
        node.connect(dest);
        // Chrome tabCapture diverts the tab's sound. Play only that source back to the listener.
        if (this.settings.monitorTabAudio && s.getAudioTracks()[0] === sys) node.connect(this.audioCtx.destination);
        if (s.getAudioTracks()[0] === sys) this.systemAudioNode = node;
      }
      audioTrack = dest.stream.getAudioTracks()[0];
    }
    this.assertVideoSourcesLive();
    const transfer = [];
    const readable = (track, source) => { const r = trackProcessor(track, source).readable; transfer.push(r); return r; };
    const msg = {
      type: "start", width, height, fps, bitrate: C.bitrate(width, height, fps),
      layout: this.display ? "screen" : "camera", composite: this.composite, region: this.region,
      bubbleScale: C.BUBBLE_DIAMETER[this.settings.bubbleSize] / 220,
      waitForWindowFrame: this.settings.mode === "window",
      screen: this.display ? readable(this.display.getVideoTracks()[0], "screen") : null,
      camera: this.camera ? readable(this.camera, "camera") : null,
      audio: !!audioTrack, audioSampleRate: 48000, audioChannels: 2, audioClockTime: audioTrack ? performance.now() / 1000 : null,
      trackAudioHoldback: Boolean(audioTrack && this.trackAudioHoldback), audioTimeOrigin: performance.timeOrigin / 1000,
    };
    this.worker = new Worker(new URL("./encoder-worker.js?v=20261207-audio-holdback", import.meta.url), { type: "module" });
    this.worker.onmessage = (e) => this.onWorker(e.data);
    this.worker.onerror = (e) => this.onWorker({ type: "error", message: e.message || "Recorder worker failed" });
    const ready = new Promise((resolve, reject) => { this.readyWaiter = { resolve, reject }; });
    this.worker.postMessage(msg, transfer);
    this.info = await ready;
    this.assertVideoSourcesLive();
    if (audioTrack) {
      this.audioReader = trackProcessor(audioTrack, "audio", { maxBufferSize: 128 }).readable.getReader();
      this.audioPump = this.pumpAudio(this.audioReader);
    }
    if (this.display) this.display.getVideoTracks()[0].addEventListener("ended", () => this.events.onSourceEnded && this.events.onSourceEnded());
    return this.info;
  }

  /** Keep the existing mixed output and encoder when a desktop audio track is replaced. */
  replaceSystemAudio(track) {
    if (!this.systemAudioNode || !this.audioDestination || this.audioCtx?.state === "closed") {
      throw new Error("No active system audio to replace.");
    }
    const node = this.audioCtx.createMediaStreamSource(new MediaStream([track]));
    node.connect(this.audioDestination);
    this.systemAudioNode.disconnect();
    this.systemAudioNode = node;
  }

  /** Read audio locally: transferring its ReadableStream loses small blocks under Windows load. */
  async pumpAudio(reader) {
    try {
      while (this.audioReader === reader) {
        const { done, value } = await reader.read();
        if (done) break;
        let transferred = false;
        try {
          if (this.audioReader !== reader) break;
          const frames = value.numberOfFrames;
          const audioPhase = this.phase, audioTime = performance.now() / 1000;
          const limit = value.sampleRate * 2;
          if (this.audioPendingFrames + frames > limit) {
            // Buffered reads resolve as microtasks. Give queued worker acknowledgments
            // one task turn after a renderer stall, without sending above the cap.
            await new Promise(resolve => setTimeout(resolve, 0));
            if (this.audioReader !== reader) break;
            if (this.audioPendingFrames + frames > limit) {
              throw new Error("Audio processing cannot keep up. Try a lower video quality.");
            }
          }
          if (audioPhase === "recording" && this.phase === "recording" && this.events.onAudio) this.events.onAudio(value);
          this.audioPendingFrames += frames;
          // TrackProcessor PTS uses the page's monotonic clock, not AudioContext.currentTime's local origin.
          try { this.worker.postMessage({ type: "audio", data: value, audioTime, audioPhase }, [value]); }
          catch (e) { this.audioPendingFrames -= frames; throw e; }
          transferred = true;
        } finally { if (!transferred) value.close(); }
      }
    } catch (e) {
      if (this.audioReader === reader) this.onWorker({ type: "error", message: e.message });
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (this.audioReader === reader) this.audioReader = null;
    }
  }

  async stopAudio() {
    const reader = this.audioReader;
    this.audioReader = null;
    if (reader) await reader.cancel().catch(() => {});
    await this.audioPump;
  }

  onWorker(m) {
    switch (m.type) {
      case "audio-consumed": this.audioPendingFrames = Math.max(0, this.audioPendingFrames - m.frames); break;
      case "ready": this.readyWaiter && this.readyWaiter.resolve(m); this.readyWaiter = null; break;
      case "tick":
        // A busy renderer can receive recording ticks after handling the Pause click.
        if (this.phase === "paused" ? m.pauseID !== this.pauseID : m.pauseID != null) break;
        if (m.pauseID != null) this.confirmedPauseID = m.pauseID;
        this.elapsed = m.elapsed;
        this.events.onTick && this.events.onTick(m);
        break;
      case "init": this.events.onInit(m.bytes, m.codecs); break;
      case "segment": this.events.onSegment(m.index, m.duration, m.bytes); break;
      case "thumb": this.events.onThumb && this.events.onThumb(m.blob); break;
      case "done": this.doneWaiter && this.doneWaiter.resolve(m); break;
      case "cancelled": this.doneWaiter && this.doneWaiter.resolve(m); break;
      case "error": {
        const error = new Error(m.message);
        if (m.code === "audio_incomplete") error.code = m.code;
        if (this.readyWaiter) { this.readyWaiter.reject(error); this.readyWaiter = null; }
        else if (this.doneWaiter) this.doneWaiter.reject(error);
        else this.events.onError?.(error);
        break;
      }
    }
  }

  get pauseConfirmed() { return this.phase === "paused" && this.pauseID === this.confirmedPauseID; }
  begin() { this.phase = "recording"; this.worker.postMessage({ type: "begin", audioTime: performance.now() / 1000 }); }
  pause({ freezeScreenFrame = false } = {}) {
    if (this.phase !== "recording") return;
    this.phase = "paused";
    this.worker.postMessage({ type: "pause", pauseID: ++this.pauseID, freezeScreenFrame, audioTime: performance.now() / 1000 });
  }
  resume({ dropScreenFrame = false } = {}) {
    if (this.phase !== "paused") return;
    this.phase = "recording";
    this.worker.postMessage({ type: "resume", dropScreenFrame, audioTime: performance.now() / 1000 });
  }
  setAnnotations(strokes, { relativeToSource = false } = {}) {
    this.worker?.postMessage({ type: "annotations", strokes, relativeToSource });
  }
  addClick(click) {
    if (this.phase !== "recording" || ![click?.x, click?.y, click?.time].every(Number.isFinite)
      || click.x < 0 || click.x > 1 || click.y < 0 || click.y > 1) return;
    this.worker?.postMessage({ type: "click", x: click.x, y: click.y, time: click.time });
  }
  setComposite(on) { this.composite = on; this.worker && this.worker.postMessage({ type: "layout", composite: on }); }

  /** Finishes encoding; resolves {duration} after the last segment has been delivered. */
  async stop() {
    this.phase = "finishing";
    const audioTime = this.trackAudioHoldback ? performance.now() / 1000 : null;
    if (this.trackAudioHoldback) this.worker.postMessage({ type: "audio-end", audioTime });
    await this.stopAudio();
    const done = new Promise((resolve, reject) => { this.doneWaiter = { resolve, reject }; });
    this.worker.postMessage({ type: "stop", audioTime: audioTime ?? performance.now() / 1000 });
    try { return await done; } finally { this.release(); }
  }
  async cancel() {
    await this.stopAudio();
    if (!this.worker) { this.release(); return; }
    const done = new Promise((resolve) => { this.doneWaiter = { resolve, reject: resolve }; });
    this.worker.postMessage({ type: "cancel" });
    await Promise.race([done, new Promise((r) => setTimeout(r, 2000))]);
    this.release();
  }
  release() {
    this.stopAudio();
    this.phase = "idle";
    for (const s of [this.display, this.mic]) if (s) s.getTracks().forEach((t) => t.stop());
    if (this.audioCtx) this.audioCtx.close().catch(() => {});
    if (this.worker) setTimeout(() => this.worker && this.worker.terminate(), 1000);
  }
}
