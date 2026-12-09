import { test, mock } from "node:test";
import assert from "node:assert/strict";

test("the first video frame after a clock jump still requests the overdue keyframe", async () => {
  const originals = new Map();
  const replace = (name, value) => { originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); };
  const frames = [];
  let time = 0, tick;
  replace("self", { postMessage() {} });
  replace("OffscreenCanvas", class { getContext() { return { fillRect() {} }; } });
  replace("VideoFrame", class { constructor(_, options) { this.timestamp = options.timestamp; } close() {} });
  replace("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode(frame, options) { frames.push({ timestamp: frame.timestamp, key: options.keyFrame }); }
    close() {}
  });
  replace("setInterval", (fn) => { tick = fn; return 1; });
  replace("clearInterval", () => {});
  mock.method(performance, "now", () => time);
  try {
    await import("../../web/reel/encoder-worker.js");
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000, audio: false } });
    await self.onmessage({ data: { type: "begin" } });
    time = 10000; tick(); // the recorder skips stale frame indexes, including 120 and 240
    const before = frames.length;
    time = 10100; tick();
    assert.equal(frames[0].key, true);
    assert.equal(frames[before].key, true, "a skipped exact modulo boundary must not suppress the next keyframe");
    assert.equal(frames[before + 1].key, false);
    await self.onmessage({ data: { type: "cancel" } });
  } finally {
    mock.restoreAll();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});

test("a video encoder with no startup output drains its queued frames once without blocking capture", async () => {
  const originals = new Map();
  const replace = (name, value) => { originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); };
  let time = 0, tick, encoder, rejectDrain;
  const drains = [], messages = [];
  replace("self", { postMessage(message) { messages.push(message); } });
  replace("OffscreenCanvas", class { getContext() { return { fillRect() {}, drawImage() {} }; } async convertToBlob() {} });
  replace("VideoFrame", class { close() {} });
  replace("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; encoder = this; }
    encode() { this.encodeQueueSize++; }
    flush() {
      drains.push(this.encodeQueueSize);
      return new Promise((_, reject) => { rejectDrain = reject; });
    }
    close() { this.state = "closed"; rejectDrain?.(new DOMException("Encoder closed", "AbortError")); }
  });
  replace("setInterval", (fn) => { tick = fn; return 1; });
  replace("clearInterval", () => {});
  mock.method(performance, "now", () => time);
  try {
    await import("../../web/reel/encoder-worker.js?startup-backlog-test");
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000, audio: false } });
    await self.onmessage({ data: { type: "begin" } });
    const advanceTo = (frame) => { time = frame * 1000 / 30 + 0.1; tick(); };
    for (let frame = 1; frame < 59; frame++) advanceTo(frame);
    assert.deepEqual(drains, []);
    advanceTo(59);
    assert.deepEqual(drains, [60]);
    for (let frame = 60; frame <= 75; frame++) advanceTo(frame);
    assert.equal(encoder.encodeQueueSize, 76);
    assert.deepEqual(drains, [60]);
    await self.onmessage({ data: { type: "cancel" } });
    assert.equal(messages.some((message) => message.type === "error"), false);
  } finally {
    if (self.onmessage) await self.onmessage({ data: { type: "cancel" } });
    mock.restoreAll();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});

test("resuming a static Windows window retains its pre-pause picture until a fresh frame arrives", async t => {
  const replacements = new Map(), painted = [];
  function replace(name, value) {
    replacements.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  t.after(() => {
    for (const [name, descriptor] of replacements) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  });
  let time = 0, tick, source;
  const screen = new ReadableStream({ start(controller) { source = controller; } });
  const frame = label => ({ label, displayWidth: 640, displayHeight: 360, close() { this.closed = true; } });
  const messages = [];
  replace("self", { postMessage(m) { messages.push(m); } });
  replace("OffscreenCanvas", class {
    getContext() { return { save() {}, restore() {}, fillRect() { painted.push("black"); }, drawImage(image) { painted.push(image.label); } }; }
    async convertToBlob() {}
  });
  replace("VideoFrame", class { close() {} });
  replace("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode() {}
    close() {}
  });
  t.mock.method(globalThis, "setInterval", fn => { tick = fn; return 1; });
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(performance, "now", () => time);
  await import("../../web/reel/encoder-worker.js?static-window-resume");
  const command = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
  const nextFrame = async value => { source.enqueue(value); await new Promise(resolve => setImmediate(resolve)); };
  await command("start", { width: 640, height: 360, fps: 15, bitrate: 500000, audio: false, screen, waitForWindowFrame: true });
  assert.equal(messages.some(m => m.type === "ready"), false);
  await nextFrame(frame("before pause"));
  assert.equal(messages.at(-1).type, "ready");
  await command("begin");
  await command("pause", { freezeScreenFrame: true, pauseID: 1 });
  const privateFrame = frame("during pause");
  await nextFrame(privateFrame);
  assert.equal(privateFrame.closed, true);
  await command("resume");
  time = 250; tick();
  assert.equal(painted.at(-1), "before pause");
  await nextFrame(frame("after resume"));
  time = 500; tick();
  assert.equal(painted.at(-1), "after resume");
  assert.equal(painted.includes("during pause"), false);
  await command("cancel");
});

test("stopping a paused recording never draws new frames to fill a backlog", async () => {
  const messages = [];
  let time = 0, frames = 0;
  const originals = new Map();
  const replace = (name, value) => { originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); };
  replace("self", { postMessage(message) { messages.push(message); } });
  replace("OffscreenCanvas", class {
    getContext() { return { fillRect() {}, drawImage() {} }; }
    async convertToBlob() {}
  });
  replace("VideoFrame", class { close() {} });
  replace("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode() { frames++; }
    async flush() {}
    close() {}
  });
  mock.method(globalThis, "setInterval", () => 1);
  mock.method(globalThis, "clearInterval", () => {});
  mock.method(performance, "now", () => time);
  try {
    await import("../../web/reel/encoder-worker.js?paused-stop-test");
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000, audio: false } });
    await self.onmessage({ data: { type: "begin" } });
    time = 250; // A stalled timer left several frames due when Pause was pressed.
    await self.onmessage({ data: { type: "pause", pauseID: 1 } });
    time = 2000;
    await self.onmessage({ data: { type: "stop" } });
    assert.equal(frames, 1);
    assert.equal(messages.at(-1).type, "done");
  } finally {
    mock.restoreAll();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});

test("audio timestamp gaps are filled with silence while paused samples stay excluded", async t => {
  const originals = new Map();
  const replace = (name, value) => { originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); };
  let time = 0, encodedFrames = 0, encodedSignalFrames = 0, slowDrain = false;
  let encodedPlanes, tick, pictures, videoTimestamps;
  const messages = [];
  replace("self", { postMessage(message) { messages.push(message); } });
  replace("OffscreenCanvas", class {
    getContext() { return { fillRect() {}, save() {}, restore() {}, drawImage(frame) { if (frame.label) pictures?.push(frame.label); } }; }
    async convertToBlob() {}
  });
  replace("VideoFrame", class { constructor(_, options) { this.timestamp = options.timestamp; } close() {} });
  replace("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode(frame) { videoTimestamps?.push(frame.timestamp); }
    async flush() {}
    close() {}
  });
  replace("AudioData", class {
    constructor(init) { Object.assign(this, init); this.closed = false; }
    copyTo(destination, { planeIndex, frameOffset, frameCount }) {
      if (this.data) destination.set(this.data.subarray(planeIndex * this.numberOfFrames + frameOffset,
        planeIndex * this.numberOfFrames + frameOffset + frameCount));
      else destination.fill(planeIndex + 0.25, 0, frameCount);
    }
    close() { this.closed = true; }
  });
  replace("AudioEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode(data) {
      encodedFrames += data.numberOfFrames;
      if (data.data) encodedSignalFrames += Array.from(data.data).filter(sample => sample !== 0).length / data.numberOfChannels;
      if (encodedPlanes) {
        for (let c = 0; c < data.numberOfChannels; c++) {
          encodedPlanes[c].push(...data.data.subarray(c * data.numberOfFrames, (c + 1) * data.numberOfFrames));
        }
      }
      if (slowDrain) {
        this.encodeQueueSize++;
        setTimeout(() => { this.encodeQueueSize = Math.max(0, this.encodeQueueSize - 1); }, 1);
      }
    }
    async flush() {}
    close() {}
  });
  mock.method(globalThis, "setInterval", callback => { tick = callback; return 1; });
  mock.method(globalThis, "clearInterval", () => {});
  mock.method(performance, "now", () => time);
  const audio = (timestampSeconds, frames) => new AudioData({ timestamp: Math.round(timestampSeconds * 1e6),
    numberOfFrames: frames, numberOfChannels: 2, sampleRate: 48000, format: "f32-planar" });
  const sendAudio = (timestampSeconds, frames) => self.onmessage({ data: {
    type: "audio", data: audio(timestampSeconds, frames), audioTime: timestampSeconds,
  } });
  try {
    await import(`../../web/reel/encoder-worker.js?audio-gap-pause-${Date.now()}`);
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000,
      audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10 } });
    await self.onmessage({ data: { type: "begin", audioTime: 10 } });
    await sendAudio(10, 4800);
    time = 500;
    await self.onmessage({ data: { type: "pause", pauseID: 1, audioTime: 10.5 } });
    // A queued pre-pause block may arrive after the worker handles Pause.
    await sendAudio(10.1, 4800);
    await sendAudio(10.5, 96000);
    time = 2500;
    await self.onmessage({ data: { type: "resume", audioTime: 12.5 } });
    await sendAudio(13.58, 4800);
    time = 3680;
    await self.onmessage({ data: { type: "stop", audioTime: 13.68 } });
    assert.equal(encodedFrames, 80640,
      "0.5s before pause + 1.18s after resume should be encoded; the 1.08s active gap becomes silence and 2s paused samples are excluded");
    assert.equal(encodedSignalFrames, 14400,
      "all three 0.1s signal blocks, including the delayed pre-pause block, must survive; the gap is silence");

    encodedFrames = 0; encodedSignalFrames = 0; time = 0; slowDrain = true;
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000,
      audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10 } });
    await self.onmessage({ data: { type: "begin", audioTime: 10 } });
    await sendAudio(10, 4800);
    await sendAudio(12, 4800);
    await self.onmessage({ data: { type: "stop", audioTime: 12.1 } });
    slowDrain = false;
    assert.equal(messages.at(-1).type, "done", `a 1.9s gap should wait for AAC batches to drain instead of overflowing the existing queue limit: ${JSON.stringify(messages.slice(-3))}`);
    assert.equal(encodedFrames, 100800, "0.1s input + 1.9s silence + 0.1s input spans 2.1s");

    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000,
      audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10 } });
    await self.onmessage({ data: { type: "begin", audioTime: 10 } });
    await sendAudio(10, 4800);
    await sendAudio(13.1, 4800);
    assert.equal(messages.at(-1).type, "error");
    assert.match(messages.at(-1).message, /missed more than two seconds/i,
      "a longer gap should stop capture instead of allocating an unbounded silence buffer");

    encodedFrames = 0; encodedSignalFrames = 0; time = 0;
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000,
      audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10 } });
    await self.onmessage({ data: { type: "begin", audioTime: 10 } });
    await sendAudio(10, 4800);
    time = 500;
    await self.onmessage({ data: { type: "stop", audioTime: 10.5 } });
    assert.equal(encodedFrames, 24000,
      "stop must flush 0.4s of active silence after the last 0.1s input block, despite the shifted timestamp origin");
    assert.equal(encodedSignalFrames, 4800, "the input signal remains present before the stop-tail silence");

    await t.test("Windows holdback keeps backtracking PCM, inserts a stable missing block, and trims private audio", async () => {
      encodedPlanes = [[], []]; time = 3000;
      const begin = 3, packetSize = 480;
      const send = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
      await send("start", { width: 1280, height: 720, fps: 30, bitrate: 1000000,
        audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: begin,
        audioTimeOrigin: performance.timeOrigin / 1000, trackAudioHoldback: true });
      await send("begin", { audioTime: begin });
      // Four successive x64 PTS residuals, including a truly backtracking
      // second packet, followed later by one real missing 10 ms packet.
      const transientMs = new Map([[1, 28], [2, 17.7], [3, 10.3], [4, 10]]);
      const expected = [[], []];
      for (let packet = 0; packet < 120; packet++) {
        const raw = begin + packet * .01 + (transientMs.get(packet) ?? 0) / 1000;
        if (packet === 76) await send("pause", { audioTime: begin + .76, pauseID: 1, freezeScreenFrame: true });
        if (packet === 84) await send("resume", { audioTime: begin + .84 });
        const isPaused = packet >= 76 && packet < 84;
        const data = new Float32Array(packetSize * 2);
        for (let c = 0; c < 2; c++) {
          const plane = data.subarray(c * packetSize, (c + 1) * packetSize);
          plane.fill((c + 1) * (packet + 1) / 256);
          if (!isPaused) expected[c].push(...(packet === 50 ? new Float32Array(packetSize) : plane));
        }
        if (packet === 50) continue;
        await send("audio", { data: new AudioData({ timestamp: Math.round(raw * 1e6),
          numberOfFrames: packetSize, sampleRate: 48000, numberOfChannels: 2, data }),
          audioTime: begin + (packet + 1) * .01 + (packet < 9 ? .1 : .002),
          audioPhase: isPaused ? "paused" : "recording" });
      }
      time = 12000; // Worker wall elapsed differs from the explicit stop marker.
      await send("audio-end", { audioTime: begin + 1.21 });
      await send("stop", { audioTime: begin + 1.21 });
      assert.deepEqual(encodedPlanes, expected);
      assert.equal(messages.at(-1).audioSeconds, 1.12);
      assert.equal(messages.at(-1).duration, 34 / 30);
    });

    await t.test("Windows tick and capture freeze before queued audio controls are applied", async () => {
      pictures = []; time = 10000;
      let source;
      const screen = new ReadableStream({ start(controller) { source = controller; } });
      const send = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
      const frame = label => ({ label, displayWidth: 640, displayHeight: 360, closed: 0, close() { this.closed++; } });
      await send("start", { width: 640, height: 360, fps: 10, bitrate: 500000, screen,
        audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10,
        audioTimeOrigin: performance.timeOrigin / 1000, trackAudioHoldback: true });
      source.enqueue(frame("legal")); await new Promise(resolve => setImmediate(resolve));
      const audioPacket = timestamp => send("audio", { data: audio(timestamp, 4800), audioTime: timestamp + 0.1,
        audioPhase: "recording" });
      await send("begin", { audioTime: 10 });
      await audioPacket(10);
      const queuedAtPause = frame("pause");
      source.enqueue(queuedAtPause);
      const firstPause = send("pause", { audioTime: 10.1, pauseID: 1 });
      time = 11000; tick(); // Pause is received, but its ordered handler hasn't run.
      assert.deepEqual(pictures, ["legal"]);
      await firstPause;
      assert.equal(queuedAtPause.closed, 1);
      // An earlier ordered Resume must never reopen video after a newer Pause.
      await send("audio", { data: audio(10.1, 4800), audioTime: 10.2, audioPhase: "paused" });
      const earlierResume = send("resume", { audioTime: 10.2 });
      const betweenControls = earlierResume.then(() => tick());
      const afterFirstResume = audioPacket(10.2);
      const laterPause = send("pause", { audioTime: 10.3, pauseID: 2 });
      await betweenControls;
      await afterFirstResume;
      await laterPause;
      assert.deepEqual(pictures, ["legal"]);
      await send("audio", { data: audio(10.3, 4800), audioTime: 10.4, audioPhase: "paused" });
      await send("resume", { audioTime: 10.4 });
      await audioPacket(10.4);
      const allowed = frame("resumed");
      source.enqueue(allowed); await new Promise(resolve => setImmediate(resolve));
      const queuedAtStop = frame("stop");
      source.enqueue(queuedAtStop);
      const ending = send("audio-end", { audioTime: 10.5 });
      time = 12000; tick(); // Stop is received before draining held PCM.
      assert.deepEqual(pictures, ["legal"]);
      await ending;
      assert.equal(queuedAtStop.closed, 1);
      await send("stop", { audioTime: 10.5 });
      assert.equal(messages.at(-1).type, "done", JSON.stringify(messages.slice(-5)));
      assert.deepEqual(pictures, ["legal", "resumed", "resumed"], JSON.stringify(messages.at(-1)));
      assert.equal(messages.at(-1).duration, 0.3);
      assert.equal(messages.at(-1).audioSeconds, 0.3);
      assert.equal(allowed.closed, 1);
      pictures = undefined;
    });

    await t.test("Windows clocks video from queued and accepted PCM, tolerates slow drift, and rejects a short result", async () => {
      const send = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
      const record = async stopTime => {
        videoTimestamps = []; encodedFrames = 0; encodedSignalFrames = 0; time = 10000;
        await send("start", { width: 640, height: 360, fps: 30, bitrate: 500000, audio: true,
          audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10,
          audioTimeOrigin: performance.timeOrigin / 1000, trackAudioHoldback: true });
        await send("begin", { audioTime: 10 });
        for (let i = 0; i < 250; i++) {
          // Renderer wall and reported PTS run 1.5% faster than the samples.
          const rawTime = 10 + i * 0.01015;
          await send("audio", { data: audio(rawTime, 480), audioTime: rawTime + 0.01015, audioPhase: "recording" });
          time = (rawTime + 0.01015) * 1000;
          tick();
          if (i === 19) {
            assert.equal(encodedFrames, 0, "the held packets have not reached the audio encoder");
            assert.equal(videoTimestamps.length, 6, "video includes the held 200 ms immediately");
          }
        }
        assert.equal(videoTimestamps.length, 75, "no double counting when held samples reach the AAC queue");
        await send("audio-end", { audioTime: stopTime });
        await send("stop", { audioTime: stopTime });
      };
      await record(12.5375);
      assert.equal(encodedFrames, 120000);
      assert.equal(encodedSignalFrames, encodedFrames, "gradual timestamp drift should not insert silence");
      assert.equal(videoTimestamps.at(-1), 2466667);
      assert.equal(messages.at(-1).audioSeconds, 2.5);
      assert.equal(messages.at(-1).duration, 2.5);
      await record(13.251);
      assert.equal(messages.at(-1).type, "error");
      assert.equal(messages.at(-1).code, "audio_incomplete");
      await send("cancel");
      videoTimestamps = undefined;
    });

    await t.test("pause joins only permitted samples without creating a silent splice", async () => {
      encodedPlanes = [[], []]; time = 10000;
      const send = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
      const packet = (timestamp, audioPhase, value) => send("audio", {
        data: new AudioData({ timestamp: Math.round(timestamp * 1e6), numberOfFrames: 4800,
          sampleRate: 48000, numberOfChannels: 2, data: new Float32Array(9600).fill(value) }),
        audioTime: timestamp + 0.1, audioPhase,
      });
      await send("start", { width: 640, height: 360, fps: 30, bitrate: 500000, audio: true,
        audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10,
        audioTimeOrigin: performance.timeOrigin / 1000, trackAudioHoldback: true });
      await send("begin", { audioTime: 10 });
      await packet(10, "recording", 0.25);
      await send("pause", { audioTime: 10.1, pauseID: 1 });
      await packet(10.1, "paused", 0.99);
      await send("resume", { audioTime: 10.2 });
      // The first 5 ms overlap raw paused time despite the projected active start.
      await packet(10.195, "recording", 0.5);
      await send("audio-end", { audioTime: 10.3 });
      await send("stop", { audioTime: 10.3 });
      const expected = [...new Float32Array(4800).fill(0.25), ...new Float32Array(4560).fill(0.5)];
      assert.deepEqual(encodedPlanes, [expected, expected]);
      assert.equal(messages.at(-1).audioSeconds, 0.195);
      encodedPlanes = undefined;
    });

    await t.test("a missing late packet is replaced during drain only when successors confirm it", async () => {
      const send = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
      for (const missing of [false, true]) {
        encodedPlanes = [[], []]; time = 10000;
        await send("start", { width: 640, height: 360, fps: 30, bitrate: 500000, audio: true,
          audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10,
          audioTimeOrigin: performance.timeOrigin / 1000, trackAudioHoldback: true });
        await send("begin", { audioTime: 10 });
        const expected = [];
        for (let packet = 0; packet < 60; packet++) {
          const fill = missing && packet === 54 ? 0 : (packet + 1) / 64;
          expected.push(...new Float32Array(480).fill(fill));
          if (!fill) continue;
          const rawTime = 10 + packet * 0.01;
          const data = new AudioData({ timestamp: Math.round(rawTime * 1e6), numberOfFrames: 480,
            sampleRate: 48000, numberOfChannels: 2, data: new Float32Array(960).fill(fill) });
          await send("audio", { data, audioTime: rawTime + 0.01, audioPhase: "recording" });
        }
        await send("audio-end", { audioTime: 10.6 });
        await send("stop", { audioTime: 10.6 });
        assert.equal(messages.at(-1).type, "done");
        assert.deepEqual(encodedPlanes, [expected, expected]);
        assert.equal(messages.at(-1).audioSeconds, 0.6);
      }
      encodedPlanes = undefined;
    });

    await t.test("a stalled final second fails independently of the long recording drift allowance", async () => {
      const send = (type, fields = {}) => self.onmessage({ data: { type, ...fields } });
      for (const ending of ["normal drift", "paused", "stalled"]) {
        time = 10000;
        await send("start", { width: 640, height: 360, fps: 15, bitrate: 500000, audio: true,
          audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10,
          audioTimeOrigin: performance.timeOrigin / 1000, trackAudioHoldback: true });
        await send("begin", { audioTime: 10 });
        for (let second = 0; second < 69; second++) {
          const raw = 10 + second;
          const receipt = ending === "normal drift" ? 10 + (second + 1) * 70 / 69 - 0.02 : raw + 1;
          await send("audio", { data: audio(raw, 48000), audioTime: receipt, audioPhase: "recording" });
        }
        if (ending === "paused") await send("pause", { audioTime: 79, pauseID: 1 });
        await send("audio-end", { audioTime: 80 });
        await send("stop", { audioTime: 80 });
        const result = messages.at(-1);
        if (ending === "stalled") {
          assert.equal(result.type, "error");
          assert.equal(result.code, "audio_incomplete");
          await send("cancel");
        } else {
          assert.equal(result.type, "done");
          assert.equal(result.audioSeconds, 69, "ordinary stop must preserve the exact sample count");
          assert.equal(result.duration, 69);
        }
      }
    });

    async function checkContinuousAudio(jitterUs, trackAudioHoldback) {
      // Chromium's mixed 48 kHz track emits 480-frame packets. Its 128-frame render
      // quantum can shift packet timestamps even when every PCM sample is present.
      encodedPlanes = [[], []]; time = 10000;
      const expected = [[], []];
      await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000,
        audio: true, audioSampleRate: 48000, audioChannels: 2, audioClockTime: 10,
        trackAudioHoldback, audioTimeOrigin: performance.timeOrigin / 1000 } });
      await self.onmessage({ data: { type: "begin", audioTime: 10 } });
      for (let packet = 0; packet < 66; packet++) {
        if (packet === 33) {
          expected.forEach(plane => plane.push(...new Float32Array(480)));
          continue; // A full missing packet must still occupy its 10 ms of the recording.
        }
        const values = new Float32Array(960);
        for (let c = 0; c < 2; c++) {
          const plane = values.subarray(c * 480, (c + 1) * 480);
          for (let i = 0; i < 480; i++) plane[i] = Math.sin(2 * Math.PI * (997 + c * 118) * (packet * 480 + i) / 48000);
          expected[c].push(...plane);
        }
        const transientJitter = packet < 28 && packet % 4 >= 2 ? jitterUs : 0;
        const timestamp = 10000000 + packet * 10000 + transientJitter;
        const data = new AudioData({ timestamp, numberOfFrames: 480, numberOfChannels: 2, sampleRate: 48000, data: values });
        await self.onmessage({ data: { type: "audio", data, audioTime: 10 + (packet + 1) * 0.01 + 0.002, audioPhase: "recording" } });
      }
      time = 10660;
      await self.onmessage({ data: { type: "stop", audioTime: 10.66 } });
      for (let c = 0; c < 2; c++) {
        assert.equal(encodedPlanes[c].length, expected[c].length, "jitter must not change the audio duration");
        assert.equal(encodedPlanes[c].findIndex((sample, i) => sample !== expected[c][i]), -1,
          "jitter must preserve every stereo PCM sample and only the missing packet becomes silence");
      }
    }

    await t.test("short timestamp jitter preserves PCM and a real gap", () => checkContinuousAudio(2667, false));
    await t.test("browser audio holdback preserves PCM through recurring 40 ms timestamp jitter",
      () => checkContinuousAudio(8000, true));
  } finally {
    slowDrain = false;
    if (self.onmessage) await self.onmessage({ data: { type: "cancel" } });
    mock.restoreAll();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});

test("legacy audio ReadableStream is consumed and its frames are closed", async () => {
  const originals = new Map();
  const replace = (name, value) => { originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name)); Object.defineProperty(globalThis, name, { configurable: true, writable: true, value }); };
  const encoded = [];
  let audioController;
  let input;
  let tickId = 0;
  const messages = [];
  replace("self", { postMessage(message) { messages.push(message); } });
  replace("OffscreenCanvas", class { getContext() { return { fillRect() {} }; } });
  replace("VideoFrame", class { constructor() {} close() {} });
  replace("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode() {}
    close() {}
  });
  replace("AudioData", class {
    constructor(init) { this.numberOfFrames = init.numberOfFrames; this.numberOfChannels = init.numberOfChannels; this.closed = false; }
    copyTo(destination) { destination.fill(0.25); }
    close() { this.closed = true; }
  });
  replace("AudioEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    configure() { this.state = "configured"; this.encodeQueueSize = 0; }
    encode(data) { encoded.push(data.numberOfFrames); }
    close() {}
  });
  replace("setInterval", () => ++tickId);
  replace("clearInterval", () => {});
  const stream = new ReadableStream({ start(controller) { audioController = controller; } });
  try {
    await import(`../../web/reel/encoder-worker.js?legacy-stream-${Date.now()}`);
    await self.onmessage({ data: { type: "start", width: 1280, height: 720, fps: 30, bitrate: 1000000,
      audio: stream, audioSampleRate: 48000, audioChannels: 2 } });
    await self.onmessage({ data: { type: "begin" } });
    input = new AudioData({ numberOfFrames: 4096, numberOfChannels: 2 });
    audioController.enqueue(input);
    audioController.close();
    // Let the asynchronous reader consume and encode the stream before cancelling the worker.
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(encoded, [4096]);
    assert.equal(input.closed, true);
    await self.onmessage({ data: { type: "cancel" } });
  } finally {
    if (audioController) { try { audioController.close(); } catch {} }
    if (input && !input.closed) input.close();
    if (self.onmessage) await self.onmessage({ data: { type: "cancel" } });
    mock.restoreAll();
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    }
  }
});
