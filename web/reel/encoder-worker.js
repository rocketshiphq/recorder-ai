// Recorder engine (module worker): the browser counterpart of RecordingSession + Compositor +
// SegmentedWriter. Screen/camera frames arrive as ReadableStreams; mixed audio arrives as AudioData
// (MediaStreamTrackProcessor). A fixed-rate clock composites the latest frames (camera bubble
// in the corner when the bubble window itself isn't part of the capture), WebCodecs encodes
// H.264 (keyframe every 4 s) + AAC 48 kHz stereo (Opus if the browser has no AAC encoder), and
// mp4-muxer writes fragmented MP4 that is cut into init.mp4 + 4 s segments for live HLS upload.
// Paused time is removed (PauseClock), like Loom's "time shift on pause".
// Runs in a worker so background-tab timer throttling never stalls the frame clock.
import { AudioBatch } from "./audio.js?v=20261126-audio-gap";
import { Muxer, StreamTarget } from "../vendor/mp4-muxer.mjs";
import { SegmentSplitter, parseInit, fragmentDuration } from "./fmp4.js";
import { PauseClock, SEGMENT_INTERVAL, drawAnnotations, drawClickRings, drawSharedFrame } from "./core.js?v=20261207-audio-holdback";

let S = null;
let incoming = Promise.resolve();
const MAX_AUDIO_GAP_SECONDS = 2;
const AUDIO_INTERVAL_HISTORY_SECONDS = MAX_AUDIO_GAP_SECONDS + 2;
const MAX_AUDIO_INTERVALS = 1024;
const TRACK_AUDIO_LOOKAHEAD_SECONDS = 0.32;
const TRACK_AUDIO_LOOKAHEAD_PACKETS = 34;
const TRACK_AUDIO_MIN_GAP_SUCCESSORS = 3;
const TRACK_AUDIO_STOP_GRACE_SECONDS = 0.5;
const post = (m, transfer) => self.postMessage(m, transfer || []);
const now = () => performance.now() / 1000;

self.onmessage = (e) => {
  const m = e.data;
  // Audio controls remain ordered with the PCM queue. Video must stop
  // accepting or drawing frames as soon as the control reaches the worker.
  if (S?.trackAudioQueue) {
    if (m.type === "pause") {
      S.videoPaused = true;
      S.pendingVideoResume = null;
    } else if (m.type === "resume") {
      S.pendingVideoResume = m;
    } else if (m.type === "audio-end" || m.type === "stop") {
      S.videoEnded = true;
      S.pendingVideoResume = null;
    }
  }
  incoming = incoming.then(() => handleMessage(m)).catch(err => {
    post({ type: "error", message: String(err && err.message || err) });
  });
  return incoming;
};

async function handleMessage(m) {
  try {
    if (m.type === "start") await start(m);
    else if (m.type === "audio") {
      if (S.trackAudioQueue) await enqueueTrackAudio(m);
      else await encodeAudio(m.data, m.audioTime);
    }
    else if (m.type === "begin") begin(m);
    else if (m.type === "audio-end" && S.trackAudioQueue) {
      S.trackStopIntervalStart = S.audioIntervalStart;
      closeAudioInterval(m.audioTime);
      clearInterval(S.timer);
    }
    else if (m.type === "pause") {
      closeAudioInterval(m.audioTime);
      S.freezeScreenFrame = m.freezeScreenFrame === true;
      S.clock.pause(controlTime(m.audioTime));
      postTick(m.pauseID);
    }
    else if (m.type === "resume") {
      if (!S.trackAudioQueue || (!S.videoEnded && S.pendingVideoResume === m)) {
        if (m.dropScreenFrame) { S.latest.screen?.close(); S.latest.screen = null; }
        S.videoPaused = false;
        S.pendingVideoResume = null;
      }
      S.clock.resume(controlTime(m.audioTime));
      openAudioInterval(m.audioTime);
    }
    else if (m.type === "layout") { S.composite = m.composite; S.bubbleScale = m.bubbleScale ?? S.bubbleScale; }
    else if (m.type === "annotations" && S) {
      S.annotations = m.strokes;
      S.sourceRelativeAnnotations = m.relativeToSource === true;
    }
    else if (m.type === "click" && S?.running && !S.stopped && Number.isFinite(m.x) && Number.isFinite(m.y)
      && Number.isFinite(m.time) && m.x >= 0 && m.x <= 1 && m.y >= 0 && m.y <= 1) {
      S.clicks.push({ x: m.x, y: m.y, time: m.time });
      if (S.clicks.length > 32) S.clicks.splice(0, S.clicks.length - 32);
    }
    else if (m.type === "stop") await stop(m);
    else if (m.type === "cancel") cancel();
  } catch (err) {
    post({ type: "error", message: String(err && err.message || err) });
  }
}

async function pickVideoConfig(width, height, fps, bitrate) {
  const level = width * height > 1920 * 1088 ? "33" : "28";
  const candidates = [`avc1.6400${level}`, `avc1.4d00${level}`, `avc1.4200${level}`];
  for (const hw of ["prefer-hardware", "no-preference"]) {
    for (const codec of candidates) {
      const config = { codec, width, height, bitrate, framerate: fps, latencyMode: "realtime", hardwareAcceleration: hw, avc: { format: "avc" } };
      try { if ((await VideoEncoder.isConfigSupported(config)).supported) return config; } catch {}
    }
  }
  throw new Error("This browser can't encode H.264 video (WebCodecs). Use an up-to-date Chrome or Edge.");
}
async function pickAudioConfig(sampleRate, numberOfChannels) {
  for (const [codec, muxCodec, br] of [["mp4a.40.2", "aac", 128000], ["opus", "opus", 128000]]) {
    const config = { codec, sampleRate, numberOfChannels, bitrate: br };
    try { if ((await AudioEncoder.isConfigSupported(config)).supported) return { config, muxCodec }; } catch {}
  }
  throw new Error("This browser can't encode AAC or Opus audio (WebCodecs).");
}

async function start(m) {
  const { width, height, fps, bitrate } = m;
  S = {
    width, height, fps, layout: m.layout, composite: !!m.composite, bubbleScale: m.bubbleScale || 1, region: m.region, annotations: [], clicks: [],
    clock: new PauseClock(), frames: 0, nextKeyFrame: 0, audioFrames: 0,
    audioChannels: m.audioChannels, audioSampleRate: m.audioSampleRate, audioBatch: m.audio ? new AudioBatch(4096, m.audioChannels) : null,
    timestampAudio: !!m.audio && Number.isFinite(m.audioClockTime),
    trackAudioQueue: m.trackAudioHoldback ? [] : null, trackAudioQueuedFrames: 0,
    trackAudioClockOffset: m.audioTimeOrigin - performance.timeOrigin / 1000,
    audioInputEnd: null, audioIntervals: [], audioIntervalStart: null,
    running: false, stopped: false,
    latest: { screen: null, camera: null }, readers: [], segments: 0, tracks: null, codecs: { video: null, audio: null },
    thumbDone: false, initPending: null, timer: null, error: null, waitingForVideoOutput: true,
  };
  S.canvas = new OffscreenCanvas(width, height);
  S.ctx = S.canvas.getContext("2d", { alpha: false, desynchronized: true });

  const vconf = await pickVideoConfig(width, height, fps, bitrate);
  let aconf = null;
  if (m.audio) aconf = await pickAudioConfig(m.audioSampleRate, m.audioChannels);

  S.splitter = new SegmentSplitter(onInit, onSegment);
  S.muxer = new Muxer({
    target: new StreamTarget({ onData: (d, p) => S.splitter.write(d, p) }),
    fastStart: "fragmented", minFragmentDuration: SEGMENT_INTERVAL, firstTimestampBehavior: "cross-track-offset",
    video: { codec: "avc", width, height },
    audio: aconf ? { codec: aconf.muxCodec, numberOfChannels: m.audioChannels, sampleRate: m.audioSampleRate } : undefined,
  });
  S.venc = new VideoEncoder({
    output: (chunk, meta) => {
      S.waitingForVideoOutput = false;
      if (meta && meta.decoderConfig && !S.codecs.video) {
        S.codecs.video = { codec: "avc", codecString: meta.decoderConfig.codec, width, height, description: copyBytes(meta.decoderConfig.description) };
      }
      S.muxer.addVideoChunk(chunk, meta);
      S.splitter.drain();
    },
    error: (e) => fail("Video encoder: " + e.message),
  });
  S.venc.configure(vconf);
  if (aconf) {
    S.aenc = new AudioEncoder({
      output: (chunk, meta) => {
        if (meta && meta.decoderConfig && !S.codecs.audio) {
          S.codecs.audio = { codec: aconf.muxCodec, codecString: meta.decoderConfig.codec, numberOfChannels: m.audioChannels, sampleRate: m.audioSampleRate,
            description: copyBytes(meta.decoderConfig.description) };
        }
        S.muxer.addAudioChunk(chunk, meta);
        S.splitter.drain();
      },
      error: (e) => fail("Audio encoder: " + e.message),
    });
    S.aenc.configure(aconf.config);
  }
  // Older capture pages transfer the audio ReadableStream with the start message.
  // Keep consuming it for already-open tabs while newer pages send AudioData messages.
  if (m.audio && typeof m.audio.getReader === "function") readAudio(m.audio);
  const ready = () => post({ type: "ready", video: vconf.codec, hardware: vconf.hardwareAcceleration, audio: aconf ? aconf.config.codec : null });
  if (m.camera) readFrames(m.camera, "camera");
  if (m.screen && m.waitForWindowFrame) {
    // A window can take several seconds to produce its first frame on Windows.
    // Start the recording clock only once the compositor has source pixels.
    const timer = setTimeout(() => fail("No video frames arrived from the selected window. Choose it again."), 15000);
    readFrames(m.screen, "screen", () => {
      clearTimeout(timer);
      if (!S.stopped && !S.error) ready();
    }).finally(() => {
      clearTimeout(timer);
      if (!S.stopped && !S.latest.screen) fail("Window sharing ended before a video frame arrived.");
    });
  } else {
    if (m.screen) readFrames(m.screen, "screen");
    ready();
  }
}

function copyBytes(d) {
  if (!d) return null;
  return d instanceof ArrayBuffer ? new Uint8Array(d.slice(0)) : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
}

function fail(message) {
  if (S.error) return;
  S.error = message;
  post({ type: "error", message });
}

async function readFrames(stream, which, firstFrame) {
  const reader = stream.getReader();
  S.readers.push(reader);
  for (;;) {
    let r;
    try { r = await reader.read(); } catch { break; }
    if (r.done) break;
    if (S.videoEnded || S.stopped) { r.value.close(); break; }
    // A static Windows source may emit nothing after resume. Keep its last
    // visible frame, and release any images received during the pause.
    if (S.videoPaused || (which === "screen" && S.freezeScreenFrame && S.clock.isPaused)) {
      r.value.close();
      continue;
    }
    const old = S.latest[which];
    S.latest[which] = r.value;
    if (firstFrame) { firstFrame(); firstFrame = null; }
    if (old) old.close();
  }
}

async function readAudio(stream) {
  const reader = stream.getReader();
  S.readers.push(reader);
  for (;;) {
    let r;
    try { r = await reader.read(); } catch { break; }
    if (r.done) break;
    try { await encodeAudio(r.value); }
    catch (err) { fail(String(err && err.message || err)); break; }
    if (S.stopped) break;
  }
}

async function enqueueTrackAudio(packet) {
  const { data } = packet;
  S.trackAudioQueue.push(packet);
  S.trackAudioQueuedFrames += data.numberOfFrames;
  while (S.trackAudioQueuedFrames >= S.audioSampleRate * TRACK_AUDIO_LOOKAHEAD_SECONDS ||
    S.trackAudioQueue.length >= TRACK_AUDIO_LOOKAHEAD_PACKETS) {
    await processTrackAudio();
  }
}

function trackActiveFrames(packet, start, interval) {
  if (packet.audioPhase !== "recording") return null;
  const { data } = packet;
  const raw = data.timestamp / 1e6;
  const first = Math.max(start, raw), last = Math.min(start, raw);
  const from = Math.max(0, Math.round((interval.start - last) * data.sampleRate));
  const to = Math.min(data.numberOfFrames, Math.round((interval.end - first) * data.sampleRate));
  return to > from ? { from, count: to - from } : null;
}

async function processTrackAudio() {
  const packet = S.trackAudioQueue.shift();
  const { data, audioTime, audioPhase } = packet;
  const frames = data.numberOfFrames;
  const duration = frames / data.sampleRate;
  S.trackAudioQueuedFrames -= frames;
  S.trackAudioProcessing = true;
  try {
    const inputStart = data.timestamp / 1e6;
    const expected = S.audioInputEnd ?? inputStart;
    const tolerance = Math.min(duration / 2, 0.005);
    const producerStep = inputStart - (S.trackPreviousRawEnd ?? inputStart);
    S.trackPreviousRawEnd = inputStart + duration;
    let gap = 0;
    if (S.trackAudioQueue.length >= TRACK_AUDIO_MIN_GAP_SUCCESSORS && producerStep >= tolerance && inputStart > expected) {
      // A missing block shifts subsequent capture and receipt timestamps. A
      // burst with a subsequent backtrack can be placed on the sample timeline.
      gap = Math.min(inputStart - expected, audioTime - duration - expected);
      let elapsed = duration;
      for (const next of S.trackAudioQueue) {
        const nextDuration = next.data.numberOfFrames / next.data.sampleRate;
        gap = Math.min(gap, next.data.timestamp / 1e6 - elapsed - expected,
          next.audioTime - nextDuration - elapsed - expected);
        elapsed += nextDuration;
      }
      if (gap < tolerance || inputStart - expected - gap > tolerance) gap = 0;
      else gap = Math.min(gap, producerStep);
    }
    const start = expected + gap, end = start + duration;
    const intervals = activeAudioIntervals();
    // Preserve confirmed interior loss. A gap touching a privacy boundary
    // has ambiguous placement and should not leave a synthetic pause seam.
    if (gap && audioPhase === "recording" &&
      intervals.some(interval => expected >= interval.start && start <= interval.end)) {
      await addSilenceForRange(expected, start);
    }
    for (const interval of intervals) {
      const range = trackActiveFrames(packet, start, interval);
      if (range) {
        await addTimestampedAudio(data, range.from, range.count);
        S.trackLastActivePacket = { received: audioTime, coveredThrough: inputStart + (range.from + range.count) / data.sampleRate };
      }
    }
    S.audioInputEnd = end;
    pruneAudioIntervals(end);
  } finally {
    S.trackAudioProcessing = false;
    data.close();
    post({ type: "audio-consumed", frames });
  }
}

async function encodeAudio(data, audioTime) {
  const frames = data.numberOfFrames;
  try {
    if (S.timestampAudio && Number.isFinite(data.timestamp) && Number.isFinite(audioTime) && S.aenc && S.aenc.state === "configured") {
      await encodeTimestampedAudio(data);
    } else if (S.running && !S.clock.isPaused && !S.stopped && S.aenc && S.aenc.state === "configured") {
      S.audioBatch.add(data, encodeAudioBatch);
    }
  } finally {
    data.close();
    post({ type: "audio-consumed", frames });
  }
}

function activeAudioIntervals() {
  return S.audioIntervalStart == null ? S.audioIntervals : [...S.audioIntervals, { start: S.audioIntervalStart, end: Infinity }];
}

async function addSilenceForRange(start, end) {
  if (!(end > start) || !S.audioBatch) return;
  const ranges = activeAudioIntervals().map(interval => ({ start: Math.max(start, interval.start),
    end: Math.min(end, interval.end) })).filter(interval => interval.end > interval.start);
  const gapFrames = ranges.reduce((total, interval) => total + Math.round((interval.end - interval.start) * S.audioSampleRate), 0);
  if (gapFrames > S.audioSampleRate * MAX_AUDIO_GAP_SECONDS) throw new Error("Audio capture missed more than two seconds of samples.");
  for (const interval of ranges) {
    let frames = Math.round((interval.end - interval.start) * S.audioSampleRate);
    while (frames > 0) {
      const space = S.audioBatch.frames - S.audioBatch.buffered;
      const count = Math.min(frames, space);
      if (count === space) await waitForAudioEncoderRoom();
      S.audioBatch.addSilence(count, encodeAudioBatch);
      frames -= count;
    }
  }
  await waitForAudioEncoderRoom();
}

async function addTimestampedAudio(data, frameOffset, frameCount) {
  let offset = 0;
  while (offset < frameCount) {
    const space = S.audioBatch.frames - S.audioBatch.buffered;
    const count = Math.min(frameCount - offset, space);
    if (count === space) await waitForAudioEncoderRoom();
    S.audioBatch.add(data, encodeAudioBatch, frameOffset + offset, count);
    offset += count;
  }
}

async function waitForAudioEncoderRoom() {
  const deadline = Date.now() + 2000;
  while (S.aenc.encodeQueueSize * 4096 > S.audioSampleRate * 2) {
    if (Date.now() >= deadline) throw new Error("Audio encoding cannot keep up. Try a lower video quality.");
    await new Promise(resolve => setTimeout(resolve, 4));
  }
}

async function encodeTimestampedAudio(data) {
  const sampleRate = data.sampleRate || S.audioSampleRate;
  const duration = data.numberOfFrames / sampleRate;
  const timestamp = data.timestamp / 1e6;
  // The 48 kHz mix delivers 10 ms of PCM per packet, but Web Audio renders in
  // 128-frame quanta. Adjacent timestamps can jump by a quantum while the PCM
  // is continuous. Stay on the sample clock within half a packet, capped at 5 ms.
  // Compare to the accumulated sample position so clock drift stays bounded.
  const tolerance = Math.min(duration / 2, 0.005);
  const start = S.audioInputEnd != null && Math.abs(timestamp - S.audioInputEnd) < tolerance
    ? S.audioInputEnd : timestamp;
  const end = start + duration;
  const coverageStart = S.audioInputEnd ?? start;
  if (start > coverageStart) await addSilenceForRange(coverageStart, start);
  for (const interval of activeAudioIntervals()) {
    const from = Math.max(start, interval.start, S.audioInputEnd ?? start);
    const to = Math.min(end, interval.end);
    if (to <= from) continue;
    const frameOffset = Math.max(0, Math.round((from - start) * sampleRate));
    const frameEnd = Math.min(data.numberOfFrames, Math.round((to - start) * sampleRate));
    if (frameEnd > frameOffset) await addTimestampedAudio(data, frameOffset, frameEnd - frameOffset);
  }
  S.audioInputEnd = Math.max(S.audioInputEnd ?? end, end);
  pruneAudioIntervals(S.audioInputEnd);
}

function pruneAudioIntervals(referenceTime) {
  const retainAfter = referenceTime - AUDIO_INTERVAL_HISTORY_SECONDS;
  S.audioIntervals = S.audioIntervals.filter(interval => interval.end > retainAfter);
  if (S.audioIntervals.length > MAX_AUDIO_INTERVALS) throw new Error("Audio capture changed state too frequently.");
}

function closeAudioInterval(audioTime) {
  if (S.timestampAudio && Number.isFinite(audioTime) && S.audioIntervalStart != null && audioTime > S.audioIntervalStart) {
    S.audioIntervals.push({ start: S.audioIntervalStart, end: audioTime });
    S.audioIntervalStart = null;
    pruneAudioIntervals(Math.max(audioTime, S.audioInputEnd ?? -Infinity));
  }
}

function openAudioInterval(audioTime) {
  if (S.timestampAudio && Number.isFinite(audioTime)) S.audioIntervalStart = audioTime;
}

function encodeAudioBatch(samples, frames) {
  if (S.aenc.encodeQueueSize * 4096 > S.audioSampleRate * 2) {
    throw new Error("Audio encoding cannot keep up. Try a lower video quality.");
  }
  const out = new AudioData({ format: "f32-planar", sampleRate: S.audioSampleRate, numberOfFrames: frames,
    numberOfChannels: S.audioChannels, timestamp: Math.round(S.audioFrames * 1e6 / S.audioSampleRate), data: samples });
  S.audioFrames += frames;
  try { S.aenc.encode(out); } finally { out.close(); }
}

function controlTime(audioTime) {
  return S.trackAudioQueue && Number.isFinite(S.trackAudioClockOffset) && Number.isFinite(audioTime)
    ? audioTime + S.trackAudioClockOffset : now();
}

function begin(m) {
  S.clock.begin(controlTime(m.audioTime));
  S.running = true;
  if (S.timestampAudio && Number.isFinite(m.audioTime)) S.audioIntervalStart = m.audioTime;
  S.timer = setInterval(tick, Math.max(5, 500 / S.fps));
  tick();
}

function trackAudioTarget(includeQueued) {
  let frames = S.audioFrames + S.audioBatch.buffered;
  if (includeQueued && S.trackAudioQueue.length) {
    let start = S.audioInputEnd ?? S.trackAudioQueue[0].data.timestamp / 1e6;
    const intervals = activeAudioIntervals();
    // Count admitted frames from both projected and source positions. The queue
    // already holds these samples, but may straddle a pause or stop boundary.
    for (const packet of S.trackAudioQueue) {
      for (const interval of intervals) frames += trackActiveFrames(packet, start, interval)?.count ?? 0;
      start += packet.data.numberOfFrames / packet.data.sampleRate;
    }
  }
  return Math.max(1, Math.round(frames * S.fps / S.audioSampleRate));
}

function tick() {
  if (!S.running || S.stopped || S.videoPaused || S.videoEnded || S.trackAudioProcessing) return;
  const t = S.clock.outputTime(now());
  if (t == null) return;
  const target = S.trackAudioQueue ? trackAudioTarget(true) : Math.floor(t * S.fps) + 1;
  let n = 0;
  while (S.frames < target && n++ < 3) emitFrame();
  if (S.frames < target - S.fps) S.frames = target - 1;   // fell far behind (machine asleep): skip ahead
  // If startup has queued two seconds of video without a single output, request one
  // drain without waiting for it in the frame loop or changing the selected encoder.
  if (S.waitingForVideoOutput && S.venc.state === "configured" && S.venc.encodeQueueSize >= S.fps * 2) {
    S.waitingForVideoOutput = false;
    S.venc.flush().catch((error) => { if (!S.stopped) fail("Video encoder: " + error.message); });
  }
  const wall = (performance.timeOrigin + performance.now()) / 1000;
  if (wall - (S.lastTick || 0) >= 0.25) {
    S.lastTick = wall;
    postTick();
  }
}

function postTick(pauseID) {
  post({ type: "tick", elapsed: S.frames / S.fps, segments: S.segments, queue: S.venc.encodeQueueSize, pauseID });
}

function draw() {
  const { ctx, width: W, height: H } = S;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, W, H);
  if (S.layout === "camera") {
    const f = S.latest.camera;
    if (f) drawCover(ctx, f, 0, 0, W, H, true);
    return;
  }
  const f = S.latest.screen;
  const frameRect = f && drawSharedFrame(ctx, f, W, H, S.region);
  const cam = S.latest.camera;
  if (S.composite && cam) {
    const short = Math.min(W, H);
    const d = Math.round(short * 0.22 * S.bubbleScale), mgn = Math.round(short * 0.03);
    const x = mgn, y = H - mgn - d;                       // bottom-left, like the Mac app's window mode
    ctx.save();
    ctx.beginPath();
    ctx.arc(x + d / 2, y + d / 2, d / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    drawCover(ctx, cam, x, y, d, d, true);
    ctx.restore();
    ctx.lineWidth = Math.max(2, d * 0.015);
    ctx.strokeStyle = "rgba(255,255,255,0.85)";
    ctx.beginPath(); ctx.arc(x + d / 2, y + d / 2, d / 2 - ctx.lineWidth / 2, 0, Math.PI * 2); ctx.stroke();
  }
  if (!S.sourceRelativeAnnotations) drawAnnotations(ctx, S.annotations, W, H);
  else if (frameRect && S.annotations.length) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(frameRect.x, frameRect.y, frameRect.width, frameRect.height);
    ctx.clip();
    ctx.translate(frameRect.x, frameRect.y);
    drawAnnotations(ctx, S.annotations, frameRect.width, frameRect.height);
    ctx.restore();
  }
  const wall = (performance.timeOrigin + performance.now()) / 1000;
  drawClickRings(ctx, S.clicks, wall, W, H, f);
  S.clicks = S.clicks.filter(click => wall - click.time < 0.5);
}

/** Fills (x, y, w, h) with the frame, cropped to cover; mirrored like a selfie view. */
function drawCover(ctx, f, x, y, w, h, mirror) {
  const sw = f.displayWidth, sh = f.displayHeight;
  const scale = Math.max(w / sw, h / sh), cw = w / scale, ch = h / scale;
  const sx = (sw - cw) / 2, sy = (sh - ch) / 2;
  if (mirror) {
    ctx.save(); ctx.translate(x + w, y); ctx.scale(-1, 1);
    ctx.drawImage(f, sx, sy, cw, ch, 0, 0, w, h);
    ctx.restore();
  } else ctx.drawImage(f, sx, sy, cw, ch, x, y, w, h);
}

function emitFrame() {
  draw();
  const i = S.frames++;
  const frame = new VideoFrame(S.canvas, { timestamp: Math.round(i * 1e6 / S.fps), duration: Math.round(1e6 / S.fps) });
  try {
    if (S.venc.state === "configured") {
      const keyFrame = i >= S.nextKeyFrame;
      if (keyFrame) S.nextKeyFrame = i + Math.round(S.fps * SEGMENT_INTERVAL);
      S.venc.encode(frame, { keyFrame });
    }
  } finally { frame.close(); }
  if (!S.thumbDone && i === Math.min(S.fps, 30)) makeThumb();
}

async function makeThumb() {
  if (S.thumbDone) return;
  S.thumbDone = true;
  const w = Math.min(960, S.width), h = Math.round(S.height * w / S.width);
  const c = new OffscreenCanvas(w, h);
  c.getContext("2d").drawImage(S.canvas, 0, 0, w, h);
  const blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.82 });
  post({ type: "thumb", blob });
}

function onInit(bytes) {
  S.tracks = parseInit(bytes);
  post({ type: "init", bytes, codecs: S.codecs }, [bytes.buffer]);
}
function onSegment(bytes) {
  const index = ++S.segments;
  const duration = fragmentDuration(bytes, S.tracks);
  post({ type: "segment", index, duration, bytes }, [bytes.buffer]);
}

async function stop(m) {
  if (!S || S.stopped) return;
  const activeStopIntervalStart = S.trackStopIntervalStart ?? S.audioIntervalStart;
  closeAudioInterval(m.audioTime);
  if (S.trackAudioQueue) {
    while (S.trackAudioQueue.length) await processTrackAudio();
  }
  if (!S.trackAudioQueue && S.timestampAudio && Number.isFinite(m.audioTime) && S.audioInputEnd != null && m.audioTime > S.audioInputEnd) {
    await addSilenceForRange(S.audioInputEnd, m.audioTime);
  }
  const wasPaused = S.clock.isPaused;
  const stoppedAt = controlTime(m.audioTime);
  S.clock.stop(stoppedAt);
  const t = S.clock.elapsed(stoppedAt);
  const target = S.trackAudioQueue ? trackAudioTarget(false) : Math.max(1, Math.round(t * S.fps));
  if (S.trackAudioQueue) {
    const audioSeconds = (S.audioFrames + S.audioBatch.buffered) / S.audioSampleRate;
    // Compare the final active interval independently so a long recording's
    // cumulative rate allowance cannot hide a terminal source stall. Require
    // both receipt and sample evidence, since either clock can lag under load.
    const lastPacket = S.trackLastActivePacket;
    const lastEvidence = Math.max(activeStopIntervalStart ?? -Infinity,
      lastPacket?.received ?? -Infinity, lastPacket?.coveredThrough ?? -Infinity);
    const terminalStall = !wasPaused && m.audioTime - lastEvidence > TRACK_AUDIO_STOP_GRACE_SECONDS;
    if (terminalStall || t - audioSeconds > Math.max(0.25, t * 0.02)) {
      post({ type: "error", code: "audio_incomplete", message: "The audio source did not cover the full recording. Try recording again." });
      return;
    }
    // Catch up to the last active sample while bounding work after a timer stall.
    S.frames = Math.max(S.frames, target - S.fps);
  }
  while ((!wasPaused || S.trackAudioQueue) && S.frames < target) emitFrame();
  S.running = false;
  S.stopped = true;
  clearInterval(S.timer);
  if (!S.thumbDone) await makeThumb();
  await S.venc.flush();
  if (S.aenc) {
    if (S.audioBatch.buffered) await waitForAudioEncoderRoom();
    S.audioBatch.flush(encodeAudioBatch);
    await S.aenc.flush();
  }
  S.muxer.finalize();
  S.splitter.drain();
  for (const r of S.readers) r.cancel().catch(() => {});
  for (const k of ["screen", "camera"]) if (S.latest[k]) { S.latest[k].close(); S.latest[k] = null; }
  S.venc.close();
  if (S.aenc) S.aenc.close();
  post({ type: "done", duration: S.frames / S.fps, segments: S.segments, audioSeconds: S.audioFrames / 48000 });
}

function cancel() {
  if (!S) return;
  for (const packet of S.trackAudioQueue ?? []) packet.data.close();
  S.trackAudioQueue = null;
  S.stopped = true; S.running = false;
  clearInterval(S.timer);
  for (const r of S.readers) r.cancel().catch(() => {});
  for (const k of ["screen", "camera"]) if (S.latest[k]) { S.latest[k].close(); S.latest[k] = null; }
  try { S.venc.close(); } catch {}
  try { S.aenc && S.aenc.close(); } catch {}
  post({ type: "cancelled" });
}
