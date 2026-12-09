import { app, BrowserWindow, desktopCapturer, ipcMain } from 'electron';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startAssetServer } from '../src/asset-server.mjs';
import { createLocalRecordingStore } from '../src/local-recordings.mjs';
import { createWindowsRecorder } from '../src/recorder.mjs';
import { createManualWindowCapture } from '../src/manual-window-capture.mjs';
import { createNativeBridge } from '../src/native-bridge.mjs';
import { createDrawingOverlay } from '../src/drawing-overlay.mjs';
import { exerciseDrawing, windowWithSyntheticAudio } from './drawing-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outArg = process.argv.find(arg => arg.startsWith('--out='));
const outDir = path.resolve(outArg ? outArg.slice(6) : path.join(here, 'adapter-out'));
const abortNegative = process.argv.includes('--abort-negative');
const verifyOutputSwitch = process.argv.includes('--verify-output-switch');
const manualPicker = process.argv.includes('--manual-picker');
const testMissingOutput = process.argv.includes('--test-missing-output');
const verifyDrawing = manualPicker && process.argv.includes('--verify-drawing');
const ownerUserID = 'synthetic-probe';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const failures = [];
let captureDiagnostics = {};
function drawingStage(stage) {
  if (!verifyDrawing) return;
  captureDiagnostics.drawingStage = stage;
  console.log(`Drawing probe ${stage}`);
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (verifyDrawing) app.commandLine.appendSwitch('force-device-scale-factor', '1.25');
// Keep the process alive after the last fixture window closes so finish() can
// persist the result and choose the exit code itself.
app.on('window-all-closed', () => {});

function hwnd(window) {
  const handle = window.getNativeWindowHandle();
  if (process.platform !== 'win32' || handle.length < 4) throw Error('Windows fixture HWND required');
  return (handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0))).toString();
}

async function fixtureServer() {
  const html = await readFile(path.join(here, 'fixture.html'));
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/fixture.html') {
      response.writeHead(404); response.end(); return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(html);
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}/fixture.html`,
    close: () => new Promise(resolve => server.close(resolve)) };
}

function fragments(bytes) {
  let count = 0;
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 8 > bytes.length) throw Error('Truncated MP4 box');
    let size = bytes.readUInt32BE(offset), header = 8;
    if (size === 1) { size = Number(bytes.readBigUInt64BE(offset + 8)); header = 16; }
    if (!Number.isSafeInteger(size) || size < header || offset + size > bytes.length) throw Error('Invalid MP4 box');
    if (bytes.toString('ascii', offset + 4, offset + 8) === 'moof') count++;
    offset += size;
  }
  return count;
}

async function run() {
  if (process.platform !== 'win32') throw Error('Windows desktop session required');
  await mkdir(outDir, { recursive: true });
  const assets = await startAssetServer();
  const fixture = await fixtureServer();
  let fixtureWindow, bridge, recorder, activeCapture, completedRecording, manualController;
  try {
    fixtureWindow = new BrowserWindow({ width: 840, height: 560, x: 40, y: 40, show: true,
      ...(verifyDrawing ? { width: 740, height: 490, x: 20, frame: false } : {}),
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
    drawingStage('loading the fixture');
    await fixtureWindow.loadURL(fixture.url);
    await sleep(1000);
    const id = hwnd(fixtureWindow);
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
    const exact = sources.filter(source => /^window:(\d+):[01]$/.test(source.id) && source.id.split(':')[1] === id);
    if (exact.length !== 1) throw Error('Fixture did not have one exact window source');
    const store = createLocalRecordingStore({ root: path.join(outDir, 'recordings') });
    let originalEndpoint, changedAt, drawing, fixtureForeground = false;
    if (manualPicker || verifyOutputSwitch) bridge = createNativeBridge({ executable: path.join(here, '../native/ReelNativeJoin.exe') });
    const systemAudioOutputPresent = manualPicker && Boolean(await bridge.defaultRenderEndpoint());
    if (verifyOutputSwitch) {
      originalEndpoint = await bridge.defaultRenderEndpoint();
      if (!originalEndpoint) throw Error('The fixture needs a default Windows output device');
    }
    async function observeOutput() {
      const current = await bridge.defaultRenderEndpoint();
      if (current && current !== originalEndpoint) changedAt ??= Date.now();
      return current;
    }
    recorder = createWindowsRecorder({ BrowserWindow: verifyDrawing && !systemAudioOutputPresent ? windowWithSyntheticAudio(BrowserWindow, drawingStage) : BrowserWindow,
      desktopCapturer, ipcMain, store, origin: assets.origin,
      defaultRenderEndpoint: verifyOutputSwitch ? observeOutput : undefined,
      openDrawingOverlay: verifyDrawing ? options => createDrawingOverlay({ BrowserWindow, origin: assets.origin,
        getDrawingTarget: async (selected, overlay) => {
          const target = await bridge.getDrawingTarget(selected, overlay);
          return target && fixtureForeground && selected === id ? { ...target, foreground: true } : target;
        } }, options) : undefined,
      onFailure: error => failures.push(error.message),
      onCompleted: ({ recording }) => { completedRecording = recording; } });
    const controller = new AbortController();
    const argumentsForCapture = { hwnd: id, pid: process.pid, meeting: { title: 'Fixture' },
      ownerUserID, systemAudio: true, microphone: false, signal: controller.signal };
    if (abortNegative) {
      const start = recorder.start(argumentsForCapture);
      const startAt = Date.now();
      setTimeout(() => controller.abort(), 300);
      let rejection = null;
      try { await start; } catch (error) { rejection = { name: error?.name ?? 'Error', message: error?.message ?? String(error), elapsedMs: Date.now() - startAt }; }
      await sleep(1000);
      const remainingWindows = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()).length;
      const completedRecordings = store.list(ownerUserID).length;
      const onlyFixtureRemains = remainingWindows === 1;
      if (rejection?.name !== 'AbortError' || !onlyFixtureRemains || completedRecordings || failures.length) {
        throw Error(`Abort control failed: ${JSON.stringify({ rejection, remainingWindows, completedRecordings, failures })}`);
      }
      return { ok: true, expectedAbort: true, onlyFixtureRemains, completedRecordings: 0,
        hwnd: id, sourceId: exact[0].id, electron: process.versions.electron };
    }
    const beganAt = Date.now();
    let pickerChoice;
    if (manualPicker) {
      manualController = createManualWindowCapture({ desktopCapturer, recorder,
        getProfile: () => ({ userID: ownerUserID }),
        getExcludedWindowHandles: () => BrowserWindow.getAllWindows()
          .filter(window => !window.isDestroyed() && window !== fixtureWindow).map(hwnd) });
      const choices = await manualController.list(ownerUserID);
      const matches = choices.filter(choice => choice.title.includes('REEL CAPTURE FIXTURE 9C41'));
      if (matches.length !== 1) throw Error('The manual picker did not expose exactly one synthetic fixture window');
      [pickerChoice] = matches;
      captureDiagnostics = { systemAudioOutputPresent, pickerChoiceFound: true };
      const start = () => manualController.start({ ownerUserID, sourceID: pickerChoice.id, consentConfirmed: true });
      if (testMissingOutput && !systemAudioOutputPresent) {
        let error;
        try { await start(); } catch (failure) { error = failure; }
        if (error?.captureErrorName !== 'NotReadableError' || manualController.state().phase !== 'failed'
          || manualController.isActive() || store.list(ownerUserID).length !== 0) {
          throw Error('Expected the system-audio recording to fail cleanly on a Windows host without an output endpoint.');
        }
        return { ok: true, method: 'missing-audio-output', ...captureDiagnostics,
          captureErrorName: error.captureErrorName, savedRecordings: 0 };
      }
      drawingStage('starting manual capture');
      await start();
      activeCapture = true;
      if (verifyDrawing) {
        await manualController.restart(ownerUserID);
        if (completedRecording || store.list(ownerUserID).length) throw Error('Discarded take appeared in the library');
      }
    } else {
      activeCapture = await recorder.start(argumentsForCapture);
    }
    const captureWindows = BrowserWindow.getAllWindows().filter(window => !window.isDestroyed() && window !== fixtureWindow);
    if (captureWindows.length !== 1 || captureWindows[0].isVisible()) throw Error('Recorder was not one hidden window');
    if (verifyOutputSwitch) {
      await sleep(5_000);
      if (changedAt) throw Error('Default output changed before the control sample');
      await writeFile(path.join(outDir, 'switch-ready.json'), JSON.stringify({ originalEndpoint }));
      const deadline = Date.now() + 45_000;
      while (!changedAt && Date.now() < deadline) await sleep(200);
      if (!changedAt) throw Error('Windows did not report a different default output device');
      await fixtureWindow.webContents.executeJavaScript('tone.frequency.value = 660');
      await sleep(10_000);
    } else if (verifyDrawing) {
      drawing = await exerciseDrawing({ BrowserWindow, fixtureWindow, manualController, ownerUserID, stage: drawingStage,
        allowHostedFocus: process.arch === 'arm64' && process.env.GITHUB_ACTIONS === 'true' ? () => { fixtureForeground = true; } : null,
        getTarget: (window, overlay) => bridge.getDrawingTarget(hwnd(window), overlay ? hwnd(overlay) : undefined) });
      drawing.syntheticAudio = !systemAudioOutputPresent;
    } else if (manualPicker) {
      await manualController.setPaused(ownerUserID, true);
      await fixtureWindow.webContents.executeJavaScript('tone.frequency.value = 880');
      await sleep(1800);
      await fixtureWindow.webContents.executeJavaScript('tone.frequency.value = 440');
      await sleep(250); // Allow the output endpoint buffer to drain before resuming.
      await manualController.setPaused(ownerUserID, false);
      // Keep the late samples independent of how long the picker and recorder take to start.
      await sleep(12_500);
    } else {
      await sleep(Math.max(0, 13_500 - (Date.now() - beganAt)));
    }
    let recording;
    if (manualPicker) {
      drawingStage('saving the recording');
      await manualController.stop(ownerUserID);
      activeCapture = null;
      drawingStage('checking the saved recording and audio sidecar');
      const recordings = store.list(ownerUserID);
      if (recordings.length !== 1 || recordings[0].processing?.phase !== 'pending'
        || recordings[0].processing?.transcriptReady || recordings[0].shareStatus !== undefined
        || recordings[0].manualRecording !== true) {
        throw Error('Manual capture did not remain saved locally without automatic transcription or sharing');
      }
      if (!completedRecording?.playable || completedRecording.id !== recordings[0].id) {
        throw Error('The production recorder did not complete a playable local recording');
      }
      const processing = store.getProcessing({ ownerUserID, id: recordings[0].id });
      if (processing?.phase !== 'pending' || processing.meeting?.manual !== true
        || processing.transcriptComplete || processing.receipt || processing.summary
        || processing.localOnly !== undefined || !Number.isSafeInteger(processing.audioFrames) || processing.audioFrames <= 0) {
        throw Error('Manual capture started processing or sharing before the user requested transcription');
      }
      const directory = path.join(outDir, 'recordings', createHash('sha256').update(ownerUserID).digest('hex'));
      const filePath = path.join(directory, `${recordings[0].id}.mp4`);
      const file = await readFile(filePath);
      const audioSidecar = path.join(directory, `${recordings[0].id}.pcm`);
      const sidecar = await readFile(audioSidecar);
      if (sidecar.length !== processing.audioFrames * 2) throw Error('Manual capture did not retain every PCM audio frame');
      const segmentCount = fragments(file);
      if (!recordings[0].durationSeconds || segmentCount < 3 || file.length < 10_000 || file.length > 20 * 1024 * 1024 || failures.length) {
        throw Error('The packaged manual capture did not save a complete local MP4');
      }
      recording = completedRecording;
      return { ok: true, method: 'production-manual-picker-recorder', recording, bytes: file.length,
        segmentCount, pcmBytes: sidecar.length, pickerChoiceID: pickerChoice.id, pickerTitle: pickerChoice.title,
        ...(drawing ? { drawing } : {}),
        recorderWindowHidden: true, electron: process.versions.electron, chromium: process.versions.chrome };
    }
    recording = await recorder.stop(activeCapture);
    activeCapture = null;
    const bytes = await readFile(recording.path);
    const segmentCount = fragments(bytes);
    if (!recording.playable || segmentCount < 3 || bytes.length < 10_000 || bytes.length > 20 * 1024 * 1024
      || store.list(ownerUserID).length !== 1 || failures.length) throw Error('Real adapter did not save a complete local recording');
    return { ok: true, method: 'production-recorder-exact-source', hwnd: id, sourceId: exact[0].id,
      recording, bytes: bytes.length, segmentCount, recorderWindowHidden: true,
      ...(verifyOutputSwitch ? { outputSwitched: true, changeAfterStartSeconds: (changedAt - beganAt) / 1000 } : {}),
      electron: process.versions.electron, chromium: process.versions.chrome };
  } catch (error) {
    if (verifyDrawing) console.error(`Drawing probe failed at ${captureDiagnostics.drawingStage}: ${error.message}`);
    throw error;
  } finally {
    drawingStage('releasing the test windows');
    if (activeCapture) {
      if (manualPicker && manualController) await manualController.stop(ownerUserID).catch(() => {});
      else await recorder.stop(activeCapture).catch(() => {});
    }
    await bridge?.dispose();
    if (fixtureWindow && !fixtureWindow.isDestroyed()) fixtureWindow.destroy();
    const closeServers = Promise.all([fixture.close(), assets.close()]);
    if (verifyDrawing) {
      // A Chromium preconnect can outlive a destroyed fixture renderer. The
      // disposable app exits after the receipt and closes the remaining sockets.
      drawingStage('closing the local fixture servers');
      await Promise.race([closeServers, sleep(2000)]);
    } else await closeServers;
  }
}

let finished = false;
const watchdog = setTimeout(() => { void finish({ ok: false, error: 'Adapter probe timed out', diagnostics: captureDiagnostics }); }, verifyOutputSwitch ? 110_000 : 75_000);
async function finish(result) {
  if (finished) return;
  finished = true; clearTimeout(watchdog);
  await mkdir(outDir, { recursive: true }).catch(() => {});
  await writeFile(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2)).catch(() => {});
  console.log(JSON.stringify(result));
  app.exit(result.ok ? 0 : 1);
}
app.whenReady().then(run).then(finish).catch(error => finish({ ok: false,
  error: { name: error?.name || 'Error', message: String(error?.message || error),
    ...(error?.captureErrorName ? { captureErrorName: error.captureErrorName } : {}) },
  diagnostics: captureDiagnostics, failures }));
