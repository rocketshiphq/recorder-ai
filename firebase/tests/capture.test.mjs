import { test } from "node:test";
import assert from "node:assert/strict";
import { CaptureSession, openMic, pickDisplay } from "../../web/reel/capture.js";
import { meetingSettings } from "../../web/reel/core.js";

function session() {
  const errors = [];
  const capture = new CaptureSession({ events: { onError: (e) => errors.push(e.message) } });
  return { capture, errors };
}
function audio(frames = 480) {
  return { numberOfFrames: frames, sampleRate: 48000, closed: 0, close() { this.closed++; } };
}

test("microphone noise suppression is configurable without changing the preferred device or other audio constraints", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const requests = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: {
    getUserMedia: async constraints => { requests.push(constraints); return {}; },
  } } });
  try {
    await openMic("preferred-mic", false);
    await openMic("preferred-mic", true);
    assert.deepEqual(requests.map(({ audio }) => audio), [
      { deviceId: { exact: "preferred-mic" }, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      { deviceId: { exact: "preferred-mic" }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    ]);
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete globalThis.navigator;
  }
});

test("pause discards queued ticks and accepts the matching encoder time", () => {
  const { capture } = session();
  const elapsedUpdates = [];
  let request;
  capture.events.onTick = ({ elapsed }) => elapsedUpdates.push(elapsed);
  capture.worker = { postMessage(message) { request = message; } };
  capture.begin();
  capture.onWorker({ type: "tick", elapsed: 7.2 });
  capture.pause();
  const firstPause = request.pauseID;
  capture.onWorker({ type: "tick", elapsed: 8 });
  assert.deepEqual(elapsedUpdates, [7.2], "a pending recording tick must not update the paused timer");
  assert.equal(capture.pauseConfirmed, false);
  capture.onWorker({ type: "tick", elapsed: 8.4, pauseID: firstPause });
  assert.equal(capture.pauseConfirmed, true);
  assert.equal(capture.elapsed, 8.4);

  capture.resume();
  capture.onWorker({ type: "tick", elapsed: 9 });
  assert.equal(capture.pauseConfirmed, false);
  assert.equal(capture.elapsed, 9);
  capture.pause();
  capture.onWorker({ type: "tick", elapsed: 8.4, pauseID: firstPause });
  assert.equal(capture.pauseConfirmed, false);
  capture.onWorker({ type: "tick", elapsed: 9.1, pauseID: request.pauseID });
  assert.equal(capture.pauseConfirmed, true);
  assert.deepEqual(elapsedUpdates, [7.2, 8.4, 9, 9.1]);
});

test("audio blocks transfer directly without a stream pull round trip", async () => {
  const { capture, errors } = session();
  const blocks = Array.from({ length: 200 }, () => audio());
  const sent = [];
  const stream = new ReadableStream({ start(c) { blocks.forEach((b) => c.enqueue(b)); c.close(); } });
  capture.audioReader = stream.getReader();
  capture.worker = { postMessage(message, transfer) {
    sent.push(message.data);
    assert.deepEqual(transfer, [message.data]);
    assert.equal(message.type, "audio");
    queueMicrotask(() => capture.onWorker({ type: "audio-consumed", frames: message.data.numberOfFrames }));
  } };
  await capture.pumpAudio(capture.audioReader);
  assert.deepEqual(sent, blocks);
  assert.ok(blocks.every((b) => b.closed === 0), "successful transfer gives ownership to the worker");
  assert.equal(capture.audioPendingFrames, 0);
  assert.equal(capture.audioReader, null);
  assert.equal(stream.locked, false);
  assert.deepEqual(errors, []);
});

test("audio transfer failures close the block and report the recording error", async () => {
  const { capture, errors } = session();
  const block = audio();
  let cancelled = false;
  const stream = new ReadableStream({ start(c) { c.enqueue(block); }, cancel() { cancelled = true; } });
  capture.audioReader = stream.getReader();
  capture.worker = { postMessage() { throw new Error("worker unavailable"); } };
  await capture.pumpAudio(capture.audioReader);
  assert.equal(block.closed, 1);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
  assert.equal(capture.audioPendingFrames, 0);
  assert.deepEqual(errors, ["worker unavailable"]);
});

test("stopping audio cancels a pending read without reporting a failure or sending a late block", async () => {
  const { capture, errors } = session();
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  capture.audioReader = stream.getReader();
  capture.worker = { postMessage() { assert.fail("no late audio message"); } };
  capture.audioPump = capture.pumpAudio(capture.audioReader);
  await capture.stopAudio();
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
  assert.equal(capture.audioReader, null);
  assert.deepEqual(errors, []);
});

test("a stalled encoder stops with a visible error before audio messages grow without bound", async () => {
  const { capture, errors } = session();
  const blocks = Array.from({ length: 210 }, () => audio());
  let sent = 0;
  const stream = new ReadableStream({ start(c) { blocks.forEach((b) => c.enqueue(b)); } });
  capture.audioReader = stream.getReader();
  capture.worker = { postMessage() { sent++; } };
  await capture.pumpAudio(capture.audioReader);
  assert.equal(sent, 200, "at most two seconds at 48 kHz remain in flight");
  assert.equal(blocks[200].closed, 1);
  assert.equal(stream.locked, false);
  assert.match(errors[0], /Audio processing.*keep up/);
});


test("a failed encoder stop still releases capture resources", async () => {
  const { capture } = session();
  let released = false;
  capture.release = () => { released = true; };
  capture.worker = { postMessage() { queueMicrotask(() => capture.onWorker({ type: "error", message: "encoder failed" })); } };
  await assert.rejects(capture.stop(), /encoder failed/);
  assert.equal(released, true);
});

test("the display picker limits only explicit Window mode and preserves other capture options", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "CaptureController");
  globalThis.CaptureController = class {
    setFocusBehavior(value) { this.focusBehavior = value; }
  };
  const options = [];
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: {
    getDisplayMedia: async option => { options.push(option); return {}; },
  }} });
  try {
    await pickDisplay({ mode: "area", fps: 30, audio: "micAndSystem", showCursor: false });
    await pickDisplay({ mode: "screen", fps: 30, audio: "none" });
    await pickDisplay({ mode: "window", fps: 30, audio: "micAndSystem" }, { windowOnly: true });
    await pickDisplay(meetingSettings());
    assert.equal(options[0].video.cursor, "never");
    assert.equal(options[0].surfaceSwitching, "exclude");
    assert.equal(options[0].systemAudio, "include");
    assert.equal(options[1].video.cursor, "always");
    assert.equal(options[1].surfaceSwitching, "include");
    assert.equal(options[0].controller.focusBehavior, "focus-capturing-application");
    assert.equal(options[1].controller, undefined);
    assert.equal(options[2].controller.focusBehavior, "focus-captured-surface");
    assert.equal(options[2].video.displaySurface, "window");
    assert.equal(options[2].systemAudio, "exclude");
    assert.equal(options[2].windowAudio, "window");
    assert.equal(options[2].audioSelection, "preferred");
    assert.equal(options[1].audioSelection, undefined);
    await pickDisplay({ mode: "screen", fps: 30, audio: "systemOnly" });
    assert.equal(options[4].audioSelection, "preferred");
    await pickDisplay({ mode: "window", fps: 30, audio: "micOnly" }, { windowOnly: true });
    assert.equal(options[5].audioSelection, undefined);
    assert.equal(options[5].windowAudio, "exclude");
    assert.equal(options[5].audio, false);
    assert.equal(options[3].video.displaySurface, undefined);
    assert.equal(options[3].systemAudio, "include");
  } finally {
    if (previous) Object.defineProperty(globalThis, "CaptureController", previous);
    else delete globalThis.CaptureController;
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else delete globalThis.navigator;
  }
});


test("ended video tracks are rejected before constructing a media processor", async () => {
  const settings = { quality: "p720", fps: 30, audio: "none" };
  const ended = { readyState: "ended" };
  const live = { readyState: "live" };
  const capture = new CaptureSession({ settings, display: { getVideoTracks: () => [ended] }, camera: live });
  await assert.rejects(capture.prepare(), /Screen sharing stopped/);
  capture.display = null;
  capture.camera = ended;
  await assert.rejects(capture.prepare(), /The camera stopped/);
  capture.camera = live;
  assert.doesNotThrow(() => capture.assertVideoSourcesLive());
  live.readyState = "ended";
  assert.throws(() => capture.assertVideoSourcesLive(), /The camera stopped/);
});

test("a screen track that ends during processor construction returns a retryable source error", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "MediaStreamTrackProcessor");
  let state = "live", processorCalls = 0;
  const track = {
    get readyState() { return state; },
    getSettings() { return { width: 640, height: 480 }; },
    stop() { state = "ended"; },
  };
  globalThis.MediaStreamTrackProcessor = class {
    constructor({ track: input }) {
      processorCalls++;
      input.stop();
      throw new DOMException("Input track cannot be ended", "InvalidStateError");
    }
  };
  try {
    const capture = new CaptureSession({ settings: { quality: "p720", fps: 30, audio: "none" },
      display: { getVideoTracks: () => [track], getAudioTracks: () => [] }, camera: null });
    await assert.rejects(capture.prepare(), /Screen sharing stopped just before recording could start\. Choose your screen, window or tab again\./);
    assert.equal(processorCalls, 1);
  } finally {
    if (previous) Object.defineProperty(globalThis, "MediaStreamTrackProcessor", previous);
    else delete globalThis.MediaStreamTrackProcessor;
  }
});

test("a burst of buffered audio lets queued worker replies drain before reporting overload", async () => {
  const { capture, errors } = session();
  const blocks = Array.from({ length: 128 }, () => audio());
  // A busy renderer resumes with one second already in flight and a full reader.
  capture.audioPendingFrames = 48000;
  const stream = new ReadableStream({ start(c) { blocks.forEach(b => c.enqueue(b)); c.close(); } });
  capture.audioReader = stream.getReader();
  const sent = [];
  capture.worker = { postMessage({ data }) {
    assert.ok(capture.audioPendingFrames <= 96000);
    sent.push(data);
  } };
  setTimeout(() => capture.onWorker({ type: "audio-consumed", frames: 48000 }), 0);
  await capture.pumpAudio(capture.audioReader);
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, blocks);
  assert.equal(capture.audioPendingFrames, 128 * 480);
});

test("stop during an audio backlog closes the waiting block without forwarding it", async () => {
  const { capture, errors } = session();
  const block = audio();
  capture.audioPendingFrames = 96000;
  capture.audioReader = new ReadableStream({ start(c) { c.enqueue(block); } }).getReader();
  capture.worker = { postMessage() { assert.fail("late audio"); } };
  const stopped = new Promise(resolve => setTimeout(() => resolve(capture.stopAudio()), 0));
  capture.audioPump = capture.pumpAudio(capture.audioReader);
  await stopped;
  assert.equal(block.closed, 1);
  assert.deepEqual(errors, []);
});

test("resuming during backlog recovery cannot turn paused audio into recording audio", async () => {
  const { capture, errors } = session();
  const block = audio();
  capture.phase = "paused";
  capture.audioPendingFrames = 96000;
  capture.events.onAudio = () => assert.fail("no paused audio in live output");
  capture.audioReader = new ReadableStream({ start(c) { c.enqueue(block); c.close(); } }).getReader();
  const sent = [];
  capture.worker = { postMessage(message) { sent.push(message); } };
  let resumedAt;
  setTimeout(() => {
    resumedAt = performance.now() / 1000;
    capture.phase = "recording";
    capture.onWorker({ type: "audio-consumed", frames: 480 });
  }, 0);
  await capture.pumpAudio(capture.audioReader);
  assert.deepEqual(errors, []);
  assert.equal(sent[0].audioPhase, "paused");
  assert.ok(sent[0].audioTime <= resumedAt);
});
