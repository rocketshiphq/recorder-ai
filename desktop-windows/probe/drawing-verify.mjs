import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const directory = process.argv.find(argument => argument.startsWith('--out='))?.slice(6);
assert.ok(directory, 'Pass the Windows probe output directory');
const { ok, drawing, recording } = JSON.parse(readFileSync(path.join(directory, 'result.json'), 'utf8'));
assert.ok(ok && drawing?.pauseResumed && drawing.dpi > 1 && recording?.playable);
assert.ok(drawing.clickRestored || (process.platform === 'win32' && process.arch === 'arm64'
  && process.env.GITHUB_ACTIONS === 'true' && drawing.hostedFocus?.selectedWindowForeground === false),
  'Mouse restoration requires native input, except on the hosted ARM64 fixture with no foreground target');
assert.notEqual(drawing.before.x, drawing.after.x);

const { streams: [video] } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
  '-show_entries', 'stream=width,height', '-of', 'json', recording.path]));
// This frameless fixture fits within 1080p. Allow for outer window edges and H.264 pixel alignment.
assert.ok(Math.abs(video.width - drawing.before.width) <= 8 && Math.abs(video.height - drawing.before.height) <= 8,
  `Expected native fixture dimensions ${drawing.before.width}×${drawing.before.height}, got ${video.width}×${video.height}`);

// The fixture feeds a continuous oscillator through the real mixer and AAC encoder.
const pcm = execFileSync('ffmpeg', ['-v', 'error', '-ss', '1', '-i', recording.path, '-t', '2',
  '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 'f32le', 'pipe:1']);
const powerByMillisecond = [];
for (let byte = 0; byte + 48 * 4 <= pcm.length; byte += 48 * 4) {
  let sum = 0;
  for (let frame = 0; frame < 48; frame++) sum += pcm.readFloatLE(byte + frame * 4) ** 2;
  powerByMillisecond.push(sum / 48);
}
assert.ok(powerByMillisecond.length >= 1900, 'Expected two seconds of fixture audio');
powerByMillisecond.sort((a, b) => a - b);
const medianPower = powerByMillisecond[Math.floor(powerByMillisecond.length / 2)];
const lowPower = powerByMillisecond[Math.floor(powerByMillisecond.length * 0.01)];
assert.ok(medianPower > 0.0001 && lowPower > medianPower * 0.01,
  'The continuous fixture tone must remain audible without recurring millisecond dropouts');

const width = 240, height = 160, frameBytes = width * height * 3;
const rgb = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', recording.path, '-an', '-vf',
  `fps=5,scale=${width}:${height}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 32 * 1024 * 1024 });
assert.ok(rgb.length >= frameBytes * 30 && rgb.length % frameBytes === 0, 'Decode the saved MP4');
const red = (r, g, b) => r > 180 && g < 118 && b < 120;
const yellowOnMagenta = (r, g, b) => r > 172 && g > 54 && g < 152 && b > 79 && b < 170;
const blue = (r, g, b) => r < 130 && g > 123 && b > 208;
const white = (r, g, b) => Math.min(r, g, b) > 210;
const dark = (r, g, b) => Math.max(r, g, b) < 105;
const matches = (frame, x, y, color) => {
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const pixel = frame + ((Math.round(y * height) + dy) * width + Math.round(x * width) + dx) * 3;
    if (color(rgb[pixel], rgb[pixel + 1], rgb[pixel + 2])) return true;
  }
  return false;
};

// Require each stable state in order. The white fixture marker first appears
// after moving the native window and confirms that the red line stayed aligned.
const expected = ['baseline', 'pen', 'moved', 'tools', 'undo', 'clear'];
const counts = Object.fromEntries(expected.map(state => [state, 0]));
let next = 0;
for (let frame = 0; frame < rgb.length; frame += frameBytes) {
  const moved = matches(frame, .055, .55, white);
  const hasPen = matches(frame, .25, .26, red);
  const hasHighlighter = matches(frame, .24, .34, yellowOnMagenta);
  const hasArrow = matches(frame, .77, .68, blue);
  if (hasPen) {
    for (const x of [.36, .45, .55, .64]) assert.equal(matches(frame, x, .045, dark), false, 'Drawing toolbar entered the MP4');
  }
  const state = !moved ? (hasPen ? 'pen' : 'baseline')
    : hasPen && hasHighlighter ? (hasArrow ? 'tools' : 'undo')
      : hasPen ? 'moved' : 'clear';
  if (state === expected[next] && ++counts[state] >= 2) next++;
}
assert.equal(next, expected.length, `Expected all six states in the saved video: ${JSON.stringify(counts)}`);
console.log(JSON.stringify({ ...drawing, verifiedVideoStates: expected, toolbarExcluded: true,
  recordedSeconds: recording.durationSeconds, video, decodedSamples: rgb.length / frameBytes }));
