import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const web = fileURLToPath(new URL('../../web/', import.meta.url));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const launchOptions = { headless: true };
if (process.env.REEL_BROWSER) launchOptions.channel = process.env.REEL_BROWSER;
else if (existsSync(chrome)) launchOptions.executablePath = chrome;

function installGestureClipboard() {
  const clipboard = window.fixtureClipboard = { text: 'Previous clipboard text', attempts: [], blocked: false };
  let click;
  addEventListener('click', event => { click = event; }, { capture: true });
  async function write(method, readText) {
    const activated = click?.isTrusted && click.eventPhase !== Event.NONE && navigator.userActivation.isActive;
    const attempt = { method, activated: Boolean(activated), settled: false };
    clipboard.attempts.push(attempt);
    try {
      if (!activated || clipboard.blocked) throw new DOMException('Clipboard denied', 'NotAllowedError');
      clipboard.text = await readText();
    } finally {
      attempt.settled = true;
    }
  }
  Object.defineProperty(navigator, 'clipboard', { value: {
    writeText: text => write('writeText', () => text),
    write: ([item]) => write('write', async () => (await item.getType('text/plain')).text()),
  } });
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  const file = ['/recorder/capture', '/notetaker/record'].includes(path) ? '/record.html' : path.startsWith('/reel/assets/') ? path.slice('/reel/assets'.length) : path === '/record' ? '/record.html' : path === '/notetaker' ? '/notetaker.html' : path === '/notetaker-meetings' ? '/notetaker-meetings.html' : path;
  try {
    let data = await readFile(join(web, file));
    if (path === '/notetaker/record') {
      data = data.toString().replace('<head>', '<head><meta name="reel-capture-url" content="/notetaker/record">')
        .replaceAll('="./', '="/reel/assets/');
    }
    if (path === '/recorder/capture') {
      data = data.toString().replaceAll('="./', '="/reel/assets/')
        .replace('href="/record"', 'href="/recorder/capture"')
        .replace('href="/library"', 'href="/recorder"');
    }
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/json' });
    res.end(data);
  }
  catch { res.writeHead(404); res.end(); }
});

test('Window mode can record on the first click and retries after a different source is shared', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    await page.addInitScript(() => {
      const key = 'reel-state:local:reel-settings';
      if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ audio: 'none', autoUpload: false, countdownSeconds: 0 }));
      }
      window.pickerCalls = [];
      window.sharedSurface = 'browser';
      window.releasedTracks = [];
      navigator.mediaDevices.getDisplayMedia = async options => {
        window.pickerCalls.push({ options, activated: navigator.userActivation.isActive });
        if (window.sharedSurface !== 'window') {
          const video = { getSettings: () => ({ displaySurface: window.sharedSurface }), stop: () => window.releasedTracks.push('video') };
          const audio = { stop: () => window.releasedTracks.push('audio') };
          return { getVideoTracks: () => [video], getTracks: () => [video, audio] };
        }
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 180;
        const stream = canvas.captureStream(30);
        const track = stream.getVideoTracks()[0];
        const getSettings = track.getSettings.bind(track);
        track.getSettings = () => ({ ...getSettings(), displaySurface: 'window' });
        const ctx = canvas.getContext('2d');
        let frame = 0;
        setInterval(() => {
          ctx.fillStyle = frame++ % 2 ? '#435da0' : '#396954';
          ctx.fillRect(0, 0, 320, 180);
        }, 33);
        return stream;
      };
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/record`);
    await page.waitForFunction(() => window.__reel?.library);
    const mode = page.locator('#mode');
    assert.equal(await mode.inputValue(), 'screen');
    await mode.selectOption('window', { timeout: 3000 });
    const record = page.getByRole('button', { name: 'Record', exact: true });
    assert.equal(await record.isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => window.pickerCalls), []);

    await record.click();
    await page.locator('#toast').filter({ hasText: 'Choose a window in the share picker' }).waitFor();
    const [picker] = await page.evaluate(() => window.pickerCalls);
    assert.equal(picker.activated, true);
    assert.equal(picker.options.video.displaySurface, 'window');
    assert.equal(picker.options.monitorTypeSurfaces, 'exclude');
    assert.equal(picker.options.surfaceSwitching, 'exclude');
    assert.deepEqual(await page.evaluate(() => window.releasedTracks), ['video', 'audio']);
    assert.equal(await page.evaluate(() => window.__reel.state().recording), null);
    assert.equal(await mode.inputValue(), 'window');
    assert.equal(await record.isEnabled(), true);

    await page.evaluate(() => { window.sharedSurface = 'monitor'; });
    await record.click();
    await page.waitForFunction(() => window.releasedTracks.length === 4);
    assert.equal(await page.evaluate(() => window.__reel.state().recording), null);
    assert.equal(await record.isEnabled(), true);

    await page.reload();
    await page.waitForFunction(() => window.__reel?.library);
    assert.equal(await mode.inputValue(), 'window');
    await page.evaluate(() => { window.sharedSurface = 'window'; });
    await record.click();
    await page.waitForFunction(() => window.__reel.state().phase === 'recording');
    assert.equal(await page.evaluate(() => window.__reel.state().recording.mode), 'window');
    assert.equal(await page.evaluate(() => window.__reel.state().bubble), null, 'window capture leaves the selected app in focus');
    if (await page.evaluate(() => 'documentPictureInPicture' in window)) {
      assert.equal(await page.locator('#float-tab-controls').isVisible(), true);
    }
    await page.waitForFunction(() => document.getElementById('live-time').textContent !== '0:00');
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await page.locator('#list .rec-item').getByRole('button', { name: 'Download', exact: true }).waitFor();
    await page.getByText('Saved in this browser', { exact: true }).waitFor();
    assert.equal(await page.locator('#last-title').textContent() !== '', true);
    await page.locator('#last-library').click();
    assert.equal(await page.locator('#last').isHidden(), true);
    assert.equal(await page.locator('#list .rec-title').evaluate(el => el === document.activeElement), true);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('Notetaker launches separately without capture and legacy meeting links remain available', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    page.on("pageerror", error => console.error("PAGE ERROR", error));
    await page.addInitScript(() => {
      window.captureRequests = 0;
      for (const method of ['getUserMedia', 'getDisplayMedia']) navigator.mediaDevices[method] = () => { window.captureRequests++; throw new Error('unexpected capture'); };
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/notetaker`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor({ state: 'attached', timeout: 5000 });
    assert.equal(await page.title(), 'Notetaker AI');
    assert.equal(await page.locator('a[data-library]').getAttribute('href'), '/library#meetings');
    assert.equal(await page.evaluate(() => window.captureRequests), 0);
    assert.equal(await page.getByRole('link', {name:'Record in browser'}).isVisible(), true);
    assert.equal(await page.locator('#mac-helper').getAttribute('href'), 'reel-notetaker://home');
    const manifest = await (await page.request.get(`${origin}/notetaker.webmanifest`)).json();
    assert.equal(manifest.id, '/notetaker'); assert.equal(manifest.start_url, '/notetaker');
    await page.evaluate(() => dispatchEvent(new Event('beforeinstallprompt', {cancelable:true})));
    assert.equal(await page.getByRole('button', {name:'Install Notetaker AI'}).isVisible(), true);
    assert.equal(await page.locator('#install-help').isHidden(), true);
    await page.evaluate(() => dispatchEvent(new Event('appinstalled')));
    assert.equal(await page.locator('#install').isHidden(), true);
    assert.equal(await page.locator('#install-help').isHidden(), true);
    for (const icon of manifest.icons) {
      const response = await page.request.get(origin + icon.src);
      assert.ok(response.ok(), icon.src);
      const png = await response.body();
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', icon.src);
      assert.equal(png.toString('ascii', 12, 16), 'IHDR', icon.src);
      assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.sizes, icon.src);
    }
    await page.goto(`${origin}/record`);
    assert.equal(await page.title(), 'Recorder AI');
    const recorderManifest = await page.locator('link[rel=manifest][href]').getAttribute('href');
    const recorder = await (await page.request.get(origin + recorderManifest)).json();
    assert.equal(recorder.id, '/record');
    assert.equal(recorder.start_url, '/record');
    await page.locator('#recording-kind-label').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#meeting-calendar-panel .mc-card').count(), 0);
    await page.goto(`${origin}/record#calendar-meeting=event-1`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor({ timeout: 5000 });
    await page.goto(`${origin}/record?mode=meeting`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#recording-kind').inputValue(), 'meeting');
    await page.goto(`${origin}/notetaker/record`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('#recording-kind').inputValue(), 'meeting');
    assert.equal(await page.locator('#recording-kind-label').isHidden(), true);
    assert.equal(await page.getByRole('link', {name: 'Download Notetaker for Mac'}).getAttribute('href'), 'https://github.com/rocketshiphq/notetaker-ai/releases/latest');
    assert.equal(await page.locator('[data-capabilities] .mc-unavailable').count(), 0);
    assert.equal(await page.locator('[data-events] .mc-empty').count(), 0);
    assert.equal(await page.locator('#install-help').isVisible(), !(await page.locator('#install-reel').isVisible()));
    await page.goto(`${origin}/record#meeting-request=${encodeURIComponent(JSON.stringify({url:'https://meet.google.com/abc-defg-hij'}))}`);
    await page.locator('#meeting-calendar-panel .mc-card').waitFor({ timeout: 5000 });
    assert.equal(await page.locator('[data-browser]').isVisible(), true);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('the recorder can preview and save a screen recording with the camera off', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    await page.route('https://**', route => route.abort());
    await page.addInitScript(() => {
      window.mediaRequests = [];
      let cameraPermission = false;
      const captureVideo = () => {
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 180;
        const ctx = canvas.getContext('2d');
        const stream = canvas.captureStream(30);
        const track = stream.getVideoTracks()[0];
        const timer = setInterval(() => {
          if (track.readyState === 'ended') return clearInterval(timer);
          ctx.fillStyle = ctx.fillStyle === '#435da0' ? '#396954' : '#435da0';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }, 33);
        return stream;
      };
      Notification.requestPermission = async () => 'denied';
      if (window.documentPictureInPicture) {
        window.documentPictureInPicture.requestWindow = async () => { throw new Error('PiP unavailable'); };
      }
      navigator.mediaDevices.enumerateDevices = async () => [
        { kind: 'videoinput', deviceId: cameraPermission ? 'fixture-camera' : '', label: cameraPermission ? 'Fixture camera' : '' },
        { kind: 'audioinput', deviceId: '', label: '' },
      ];
      navigator.mediaDevices.getUserMedia = async ({ video, audio }) => {
        window.mediaRequests.push(video ? 'camera' : 'microphone');
        if (video) {
          if (window.denyCamera) throw new DOMException('Permission denied', 'NotAllowedError');
          cameraPermission = true;
          return captureVideo();
        }
        if (!audio) throw new Error('Expected microphone constraints');
        const context = new AudioContext();
        await context.resume();
        return context.createMediaStreamDestination().stream;
      };
      navigator.mediaDevices.getDisplayMedia = async () => {
        window.mediaRequests.push('display');
        const stream = captureVideo(), track = stream.getVideoTracks()[0];
        const getSettings = track.getSettings.bind(track);
        track.getSettings = () => ({ ...getSettings(), displaySurface: 'browser' });
        return stream;
      };
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(`${origin}/record`);
    const camera = page.locator('#camera');
    const bubble = page.locator('#camera-on');
    const preview = page.locator('#preview-toggle');
    const video = page.locator('#preview');
    const requests = () => page.evaluate(() => window.mediaRequests);
    const waitForPreview = () => page.locator('#preview-status').filter({ hasText: 'Preview is ready.' }).waitFor();
    const waitForDevices = () => page.locator('#mic option').first().waitFor({ state: 'attached' });
    await waitForDevices();
    assert.equal(await camera.isEnabled(), true);
    assert.equal(await camera.locator('option:checked').textContent(), 'Camera off');
    assert.equal(await bubble.isChecked(), false);
    assert.deepEqual(await requests(), [], 'loading settings never asks for media access');

    await preview.click();
    await waitForPreview();
    assert.deepEqual(await requests(), ['microphone']);
    assert.equal(await video.isHidden(), true);
    await preview.click();

    await camera.selectOption({ label: 'Default camera' });
    assert.equal(await bubble.isChecked(), true);
    await page.reload();
    await waitForDevices();
    assert.equal(await camera.locator('option:checked').textContent(), 'Default camera');
    assert.equal(await bubble.isChecked(), true);
    assert.deepEqual(await requests(), []);
    await preview.click();
    await waitForPreview();
    await camera.locator('option', { hasText: 'Fixture camera' }).waitFor({ state: 'attached' });
    assert.deepEqual(await requests(), ['camera', 'microphone']);
    assert.equal(await video.isVisible(), true);

    await camera.selectOption({ label: 'Camera off' });
    assert.equal(await bubble.isChecked(), false);
    assert.equal(await video.isHidden(), true);
    await page.reload();
    await waitForDevices();
    assert.equal(await camera.locator('option:checked').textContent(), 'Camera off');
    assert.equal(await bubble.isChecked(), false);
    await bubble.check();
    assert.equal(await camera.locator('option:checked').textContent(), 'Default camera');
    await bubble.uncheck();
    assert.equal(await camera.locator('option:checked').textContent(), 'Camera off');

    await page.locator('#audio').selectOption('none');
    await page.locator('#auto-upload').uncheck();
    await page.locator('#recording-settings > summary').click();
    await page.locator('#countdown').selectOption('0');
    await page.locator('#start').click();
    await page.waitForFunction(() => window.__reel.state().phase === 'recording');
    assert.deepEqual(await requests(), ['display']);
    assert.equal(await page.evaluate(() => window.__reel.state().session.camera), null);
    await page.waitForFunction(() => window.__reel.state().session.elapsed >= 1);
    await page.evaluate(() => {
      const session = window.__reel.state().session;
      const stop = session.stop.bind(session);
      session.stop = async () => {
        await new Promise(resolve => { window.finishFixtureSave = resolve; });
        return stop();
      };
    });
    await page.locator('#stop').click();
    await page.locator('#local-recordings').getByText(/Saving… Keep this tab open/).waitFor();
    await page.evaluate(() => window.finishFixtureSave());
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#local-recordings').getByRole('button', { name: 'Download' }).click(),
    ]);
    assert.match(download.suggestedFilename(), /\.mp4$/);
    const bytes = await readFile(await download.path());
    assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
    const clip = await page.evaluate(() => window.__reel.library.list()[0]);
    assert.equal(clip.captureState, 'complete');
    assert.ok(clip.durationSeconds > 0);
    assert.deepEqual(await requests(), ['display']);

    await page.locator('#mode').selectOption('camera');
    assert.equal(await camera.locator('option:checked').textContent(), 'Default camera');
    assert.equal(await camera.locator('option', { hasText: 'Camera off' }).evaluate(option => option.disabled && option.hidden), true);
    await page.evaluate(() => { window.denyCamera = true; });
    await page.locator('#start').click();
    await page.locator('#toast').filter({ hasText: 'Camera permission was denied.' }).waitFor();
    assert.deepEqual(await requests(), ['display', 'camera']);
    assert.equal(await page.evaluate(() => window.__reel.state().phase), 'idle');
    await page.locator('#mode').selectOption('screen');
    assert.equal(await camera.locator('option:checked').textContent(), 'Camera off');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('the tab handoff keeps the recording mode and copies the share link when an upload is ready', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    await page.route('https://**', route => route.abort());
    const example = JSON.parse(await readFile(new URL('../../organization.example.json', import.meta.url), 'utf8'));
    const storageWrites = [];
    let rejectMetadata = false;
    let readyGate;
    const isReadyMetadata = request => decodeURIComponent(request.url()).includes('/meta.json') &&
      /"status"\s*:\s*"ready"/.test(request.postData() || '');
    const holdReady = async (click, inspect) => {
      let release;
      readyGate = new Promise(resolve => { release = resolve; });
      try {
        await Promise.all([page.waitForRequest(isReadyMetadata), click()]);
        await inspect();
      } finally {
        release();
        readyGate = null;
      }
    };
    await page.addInitScript(installGestureClipboard);
    await page.route('https://firestore.googleapis.com/**', route => route.fulfill({ json: {},
      headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST,PATCH' } }));
    await page.route('https://firebasestorage.googleapis.com/**', async route => {
      const request = route.request();
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET,POST,PATCH', 'access-control-expose-headers': 'x-goog-upload-url,x-goog-upload-status' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const requestHeaders = request.headers();
      if (request.method() === 'POST') storageWrites.push({ url: request.url(), auth: requestHeaders.authorization });
      if (request.method() === 'POST' && decodeURIComponent(request.url()).includes('/meta.json')) {
        if (rejectMetadata) {
          return route.fulfill({ status: 400, json: { error: 'Fixture metadata rejected' }, headers });
        }
        if (isReadyMetadata(request)) await readyGate;
      }
      if (requestHeaders['x-goog-upload-command'] === 'start') headers['x-goog-upload-url'] = 'https://firebasestorage.googleapis.com/upload/fixture-session';
      if (request.url().endsWith('/fixture-session')) headers['x-goog-upload-status'] = 'final';
      return route.fulfill({ json: {}, headers });
    });
    await page.route('**/organization.json', route => route.fulfill({ json: example }));
    await page.route(`${example.speechServiceURL}/**`, route => {
      const request = route.request();
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      assert.equal(request.headers().authorization, 'Bearer fixture-token');
      return route.fulfill({ headers, json: request.url().endsWith('/transcription')
        ? { engine: 'OpenAI gpt-transcribe', text: 'Private fixture transcript.' }
        : { engine: 'OpenAI gpt-6.1-sol', summary: 'Private fixture summary.' } });
    });
    await page.route('https://www.gstatic.com/firebasejs/**/firebase-app.js', route => route.fulfill({
      contentType: 'text/javascript', body: 'export function initializeApp() { return {}; }',
    }));
    await page.route('https://www.gstatic.com/firebasejs/**/firebase-auth.js', route => route.fulfill({
      contentType: 'text/javascript', body: `
        let receive;
        const member = { uid: 'member', email: 'member@northwind.example', emailVerified: true, getIdToken: async () => 'fixture-token' };
        const auth = { currentUser: sessionStorage.getItem('fixtureMember') ? member : null };
        export function getAuth() { return auth; }
        export function onAuthStateChanged(_, fn) { receive = fn; receive(auth.currentUser); }
        export class GoogleAuthProvider { setCustomParameters() {} }
        export async function signInWithPopup() {
          window.signInAttempts = (window.signInAttempts || 0) + 1;
          window.signInHadActivation = navigator.userActivation.isActive;
          if (window.cancelNextSignIn) throw { code: 'auth/popup-closed-by-user' };
          sessionStorage.setItem('fixtureMember', 'yes');
          auth.currentUser = member;
          setTimeout(() => receive(member), 0);
          return { user: member };
        }
        export async function signOut() {
          sessionStorage.removeItem('fixtureMember');
          auth.currentUser = null;
          receive(null);
        }`,
    }));
    await page.addInitScript(() => {
      const key = 'reel-state:demo-reel:northwind.example:reel-settings';
      if (!localStorage.getItem(key)) {
        localStorage.setItem(key, JSON.stringify({ mode: 'camera', cameraEnabled: true, audio: 'micAndSystem', countdownSeconds: 0, autoUpload: true }));
      }
      window.captureCalls = [];
      window.chosenSurface = 'window';
      Notification.requestPermission = async () => { window.captureCalls.push('notification'); return 'denied'; };
      const toneTrack = async () => {
        const context = new AudioContext();
        await context.resume();
        const output = context.createMediaStreamDestination(), tone = context.createOscillator();
        tone.connect(output);
        tone.start();
        return output.stream.getAudioTracks()[0];
      };
      navigator.mediaDevices.getUserMedia = async ({ video, audio }) => {
        window.captureCalls.push('camera/mic');
        if (window.fixtureMeeting && !video && audio) return new MediaStream([await toneTrack()]);
        throw new Error('unexpected device');
      };
      if (window.documentPictureInPicture) {
        window.documentPictureInPicture.requestWindow = async () => { window.captureCalls.push('pip'); throw new Error('PiP unavailable'); };
      }
      navigator.mediaDevices.getDisplayMedia = async (options) => {
        window.captureCalls.push({ options, activation: navigator.userActivation.isActive });
        if (window.chosenSurface !== 'browser') {
          const video = { getSettings: () => ({ displaySurface: window.chosenSurface }), stop: () => window.captureCalls.push('stop video') };
          const audio = { stop: () => window.captureCalls.push('stop audio') };
          return { getVideoTracks: () => [video], getTracks: () => [video, audio] };
        }
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 180;
        const stream = canvas.captureStream(30);
        const track = stream.getVideoTracks()[0];
        if (window.fixtureMeeting) stream.addTrack(await toneTrack());
        const getSettings = track.getSettings.bind(track);
        track.getSettings = () => ({ ...getSettings(), displaySurface: 'browser' });
        const ctx = canvas.getContext('2d');
        let frame = 0;
        setInterval(() => {
          ctx.fillStyle = frame++ % 2 ? '#435da0' : '#396954';
          ctx.fillRect(0, 0, 320, 180);
        }, 33);
        window.fixtureTabTrack = track;
        return stream;
      };
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.setViewportSize({ width: 380, height: 328 });
    await page.goto(`${origin}/recorder/capture?source=tab&mic=off&camera=off&share=off`);
    await page.waitForFunction(() => window.__reel?.library);
    assert.equal(await page.locator('#tab-microphone').isChecked(), false);
    assert.equal(await page.locator('#camera-on').isChecked(), false);
    assert.equal(await page.locator('#auto-upload').isChecked(), false);
    await page.locator('#recording-settings > summary').click();
    await page.locator('#countdown').selectOption('0');
    await page.locator('#tab-sound').uncheck();
    await page.locator('#tab-sound').check();
    // Editing the tab audio or an unrelated preference must preserve the saved mic choice.
    await page.goto(`${origin}/recorder/capture?source=tab`);
    const chooseTab = page.getByRole('button', { name: 'Choose a tab' });
    await chooseTab.waitFor();
    assert.equal(await page.locator('#sign-in').isVisible(), false);
    assert.equal(await page.locator('#install-reel').isVisible(), false);
    assert.equal(await page.locator('link[rel=manifest]').getAttribute('href'), null);
    assert.equal(await page.locator('#tab-microphone').isChecked(), true);
    assert.equal(await page.locator('#auto-upload').isChecked(), true);
    assert.equal(await page.locator('#copy-on-stop').isChecked(), true);
    assert.equal(await page.locator('#tab-microphone').isVisible(), true);
    assert.equal(await page.locator('#tab-sound').isVisible(), true);
    assert.equal(await page.locator('#camera-on').isVisible(), true);
    assert.equal(await page.locator('#preview').isVisible(), false);
    assert.equal(await page.locator('#local-recordings').isVisible(), false);
    const chooseBox = await chooseTab.boundingBox();
    assert.ok(chooseBox && chooseBox.y >= 0 && chooseBox.y + chooseBox.height <= 328, 'Choose a tab fits in popup viewport');
    const settings = page.locator('#recording-settings');
    assert.equal(await settings.locator(':scope > summary').textContent(), 'Settings');
    await settings.locator(':scope > summary').click();
    assert.equal(await page.locator('#camera').isVisible(), true);
    assert.equal(await page.locator('#mic').isVisible(), true);
    await settings.locator(':scope > summary').click();
    await page.getByRole('button', { name: 'Saved recordings' }).click();
    assert.equal(await page.getByRole('link', { name: 'Previous browser recordings' }).getAttribute('href'),
      example.webBase + '/record#local-recordings');
    await page.getByRole('button', { name: 'Hide saved recordings' }).click();
    assert.equal(await page.locator('#mode-setting').isVisible(), false);
    assert.deepEqual(await page.evaluate(() => window.captureCalls), []);

    await chooseTab.click();
    await page.locator('#toast').filter({ hasText: 'Choose a browser tab' }).waitFor();
    const [picker, ...closedTracks] = await page.evaluate(() => window.captureCalls);
    assert.equal(picker.activation, true);
    assert.equal(picker.options.video.displaySurface, 'browser');
    assert.equal(picker.options.monitorTypeSurfaces, 'exclude');
    assert.equal(picker.options.systemAudio, 'exclude');
    assert.ok(picker.options.audio, 'tab audio remains available when requested');
    assert.deepEqual(closedTracks, ['stop video', 'stop audio']);
    assert.equal(await page.evaluate(() => window.__reel.state().recording), null);

    await page.locator('#tab-microphone').uncheck();
    await page.locator('#tab-sound').uncheck();
    await page.locator('#camera-on').uncheck();
    await page.evaluate(() => { window.chosenSurface = 'browser'; window.captureCalls = []; });
    await chooseTab.click();
    await page.waitForFunction(() => window.__reel.state().phase === 'recording');
    assert.equal(await page.evaluate(() => window.__reel.state().recording.mode), 'window');
    assert.equal(await page.evaluate(() => window.captureCalls[0].options.audio), false);
    await page.waitForTimeout(2200);
    await page.locator('#stop').click();
    await page.locator('#local-recordings').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#tab-library-toggle').getAttribute('aria-expanded'), 'true');
    const clip = page.locator('#list .rec-item');
    const save = clip.getByRole('button', { name: 'Sign in to save online' });
    await save.waitFor();
    assert.equal(await page.evaluate(() => window.fixtureTabTrack.readyState), 'ended');
    assert.deepEqual(await page.evaluate(() => window.fixtureClipboard.attempts), [], 'signed-out Stop leaves the clipboard alone');
    const clipId = await clip.getAttribute('data-id');
    await page.evaluate(() => { window.cancelNextSignIn = true; });
    await save.click();
    await page.waitForFunction(() => window.signInAttempts === 1);
    assert.equal(await clip.getAttribute('data-id'), clipId);
    assert.equal(await clip.getByRole('button', { name: 'Download' }).isVisible(), true);

    await page.goto(`${origin}/record`);
    await page.locator('#sign-in').click();
    await page.locator('#sign-out').waitFor();
    await clip.getByRole('button', { name: 'Upload', exact: true }).waitFor();
    assert.equal(await page.evaluate((id) => window.__reel.library.get(id).upload, clipId), 'localOnly');
    assert.deepEqual(storageWrites, [], 'sign-in alone does not upload the clip');
    await page.locator('#sign-out').click();
    await page.locator('#sign-in').waitFor();

    await page.goto(`${origin}/recorder/capture?source=tab`);
    await page.getByRole('button', { name: 'Saved recordings' }).click();
    await clip.getByRole('button', { name: 'Download' }).waitFor();
    assert.equal(await clip.getAttribute('data-id'), clipId);
    const lastLink = page.locator('#last-link');
    const clipboard = () => page.evaluate(() => window.fixtureClipboard);
    const oldText = (await clipboard()).text;
    // Fail both the tab's HLS metadata and its MP4 fallback before allowing Retry.
    rejectMetadata = true;
    await save.click();
    const retry = clip.getByRole('button', { name: 'Retry upload' });
    await retry.waitFor();
    rejectMetadata = false;
    assert.equal(await page.evaluate(() => window.signInHadActivation), true);
    assert.equal(new URL(page.url()).pathname, '/recorder/capture');
    assert.equal((await clipboard()).attempts[0]?.activated, true, 'explicit signed-out upload reserves the gesture');
    assert.equal((await clipboard()).text, oldText);
    assert.equal(await lastLink.isHidden(), true);
    assert.equal(await clip.getByRole('button', { name: 'Download' }).isVisible(), true);

    await holdReady(() => retry.click(), async () => {
      const { attempts, text } = await clipboard();
      assert.deepEqual(attempts.at(-1), { method: 'write', activated: true, settled: false });
      assert.equal(text, oldText, 'a pending upload must leave the clipboard alone');
      assert.equal(await lastLink.isHidden(), true);
    });

    await page.waitForFunction(id => window.__reel.library.get(id).upload === 'uploaded', clipId);
    const clipURL = await page.evaluate(id => {
      const { library, C, publisher } = window.__reel;
      return C.shareURL(library.get(id), publisher.cfg);
    }, clipId);
    await page.waitForFunction(url => window.fixtureClipboard.text === url, clipURL);
    await lastLink.waitFor();
    assert.equal(await lastLink.getAttribute('href'), clipURL);
    assert.ok(storageWrites.some(write => write.auth === 'Firebase fixture-token' && decodeURIComponent(write.url).includes('/meta.json')),
      'saving sends an authorized metadata upload');

    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

    await page.goto(`${origin}/recorder/capture`);
    assert.equal(await page.locator('link[rel=manifest][href]').getAttribute('href'), '/recorder/manifest.webmanifest');
    await page.getByRole('button', { name: 'Start recording' }).waitFor();
    assert.equal(await page.locator('#recorder-home').getAttribute('href'), '/recorder/capture');
    assert.equal(await page.getByRole('link', { name: 'Online library' }).getAttribute('href'), '/recorder');
    await page.getByRole('link', { name: 'Previous browser recordings' }).waitFor();
    await page.goto(`${origin}/record`);
    await page.getByRole('button', { name: 'Start recording' }).waitFor();
    assert.equal(await page.locator('#mode').inputValue(), 'camera');
    for (const suffix of ['&mode=meeting', '#meeting-request=stale']) {
      await page.goto(`${origin}/record?source=tab${suffix}`);
      await page.getByRole('button', { name: 'Choose a tab' }).waitFor();
      assert.equal(await page.locator('#meeting-setup').isHidden(), true);
      assert.equal(await page.locator('#recording-kind-label').isHidden(), true);
      assert.equal(await page.locator('#mode-setting').isHidden(), true);
      assert.equal(new URL(page.url()).hash, '');
    }

    await page.goto(`${origin}/recorder/capture?source=tab`);
    await page.locator('#sign-out').waitFor({ state: 'attached' });
    await page.waitForFunction(async () => (await window.__reel?.publisher.session())?.uid === 'member');
    await page.locator('#tab-microphone').uncheck();
    await page.locator('#tab-sound').uncheck();
    await page.locator('#camera-on').uncheck();
    await page.evaluate(() => {
      window.chosenSurface = 'browser';
      window.fixtureClipboard.blocked = true;
    });
    await chooseTab.click();
    await page.waitForFunction(() => window.__reel.state().phase === 'recording');
    await page.waitForFunction(() => window.__reel.state().session.elapsed >= 1);
    const newURL = await page.evaluate(() => {
      const { state, C, publisher } = window.__reel;
      return C.shareURL(state().recording, publisher.cfg);
    });
    await holdReady(() => page.locator('#stop').click(), async () => {
      assert.equal((await clipboard()).attempts[0]?.activated, true);
      assert.equal(await lastLink.isHidden(), true);
    });
    await lastLink.waitFor();
    assert.equal(await lastLink.getAttribute('href'), newURL);
    assert.equal((await clipboard()).text, oldText, 'a denied write must preserve the previous clipboard');
    await page.evaluate(() => { window.fixtureClipboard.blocked = false; });
    await page.locator('#last-copy').click();
    await page.waitForFunction(url => window.fixtureClipboard.text === url, newURL);
    await page.waitForFunction(() => window.__reel.publisher.uploads.size === 0);

    await page.goto(`${origin}/record?mode=meeting`);
    await page.locator('#sign-out').waitFor();
    const writesBeforeMeeting = storageWrites.length;
    await page.evaluate(() => {
      window.fixtureMeeting = true;
      window.chosenSurface = 'browser';
    });
    await page.locator('#meeting-title').fill('Private fixture meeting');
    await page.locator('#start').click();
    await page.waitForFunction(() => window.__reel.state().phase === 'recording');
    const meetingPicker = await page.evaluate(() => window.captureCalls.find(call => call.options)?.options);
    assert.equal(meetingPicker.video.displaySurface, undefined);
    assert.equal(meetingPicker.monitorTypeSurfaces, 'include');
    assert.equal(meetingPicker.systemAudio, 'include');
    const meetingID = await page.evaluate(() => window.__reel.state().recording.id);
    await page.waitForFunction(() => window.__reel.state().session.elapsed >= 1);
    await page.locator('#stop').click();
    await page.waitForFunction(id => window.__reel.library.get(id).summary === 'Private fixture summary.', meetingID);
    await page.locator(`[data-id="${meetingID}"]`).getByRole('button', { name: 'Meeting notes' }).click();
    await page.locator('#meeting-transcript').filter({ hasText: 'Private fixture transcript.' }).waitFor();
    assert.equal(await page.locator('#meeting-summary').textContent(), 'Private fixture summary.');
    assert.equal(await page.evaluate(id => window.__reel.library.get(id).upload, meetingID), 'localOnly');
    assert.deepEqual((await clipboard()).attempts, []);
    assert.equal((await clipboard()).text, oldText);
    assert.equal(await lastLink.isHidden(), true);
    assert.equal(storageWrites.length, writesBeforeMeeting, 'meeting Stop does not publish to share storage');
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});


test('team deployments open the full Notetaker workspace and keep deep links', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    const origin = `http://127.0.0.1:${server.address().port}`;
    const example = JSON.parse(await readFile(new URL('../../organization.example.json', import.meta.url), 'utf8'));
    // Library and Notetaker on one origin: Notetaker is its own page.
    await page.route('**/organization.json', route => route.fulfill({ json: { ...example, webBase: origin, notesBaseURL: origin + '/library' } }));
    await page.route('https://**', route => route.abort());
    await page.goto(`${origin}/notetaker#calendar-meeting=event-1`);
    await page.waitForURL(`${origin}/notetaker-meetings#calendar-meeting=event-1`);
    await page.locator('#nav-meetings').waitFor();
    assert.equal(await page.locator('html').getAttribute('data-product'), 'notetaker');
    assert.equal(await page.locator('#view-title').textContent(), 'Meeting calendar');
    assert.equal(await page.locator('#nav-library').isVisible(), false);
    await page.goto(`${origin}/notetaker`);
    await page.waitForURL(`${origin}/notetaker-meetings`);
    await page.locator('#nav-meetings[aria-current="page"]').waitFor();
    assert.equal(await page.title(), 'Meetings · Notetaker AI');
    assert.equal(await page.locator('#other-product').getAttribute('href'), origin + '/library');
    // Library proxied on another origin: Notetaker opens there, where people are already signed in.
    await page.unroute('**/organization.json');
    await page.unroute('https://**');
    const hub = 'https://hub.northwind.example';
    await page.route('**/organization.json', route => route.fulfill({ json: { ...example, notesBaseURL: hub + '/reel' } }));
    await page.route(hub + '/notetaker*', route => route.fulfill({ contentType: 'text/html', body: '<title>proxied</title>' }));
    await page.goto('about:blank');
    await page.goto(`${origin}/notetaker?view=compact#meetings/reel_${'a'.repeat(64)}`);
    await page.waitForURL(`${hub}/notetaker?view=compact#meetings/reel_${'a'.repeat(64)}`);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('failed cloud recording recovery keeps its failed status and offers private downloads only', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    const example = JSON.parse(await readFile(new URL('../../organization.example.json', import.meta.url), 'utf8'));
    await page.route('**/organization.json', route => route.fulfill({ json: example }));
    const event = { id: 'a'.repeat(64), title: 'Partial capture', start: '2026-11-19T12:00:00Z',
      status: 'failed', capture_provider: 'cloud', failure_category: 'capture_interrupted',
      video_available: true, recovery_available: true };
    let posted = false;
    const download = 'https://storage.googleapis.com/reel-fixture/partial-summary.json';
    await page.context().route(download, route => route.fulfill({ json: { partial: true } }));
    await page.route('https://meetings.northwind.example/calendar/**', async route => {
      const request = route.request();
      const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization,content-type', 'access-control-allow-methods': 'GET,POST' };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      assert.equal(request.headers().authorization, 'Bearer token-owner');
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/recover')) {
        assert.equal(path, `/calendar/meetings/${event.id}/recover`);
        assert.equal(request.method(), 'POST');
        assert.deepEqual(request.postDataJSON(), {});
        posted = true;
        event.recovery_status = 'processing';
      }
      if (path.endsWith('/artifacts/summary')) {
        assert.equal(path, `/calendar/meetings/${event.id}/artifacts/summary`);
        assert.equal(request.method(), 'GET');
        return route.fulfill({ json: { url: download }, headers });
      }
      await route.fulfill({ json: path === '/calendar/settings'
        ? { events: [event], capabilities: { calendar: true, bot: true } } : { meetings: [] }, headers });
    });
    const origin = `http://127.0.0.1:${server.address().port}`;
    await page.goto(origin + '/notetaker-meetings');
    await page.evaluate(async () => {
      const { mountMeetingCalendar } = await import('/meeting-calendar.js');
      const container = document.createElement('div');
      container.id = 'test-recovery-calendar';
      document.body.append(container);
      window.testRecoveryCalendar = mountMeetingCalendar({
        container, session: async () => ({ uid: 'owner', getIdToken: async () => 'token-owner' }),
      });
    });
    const calendar = page.locator('#test-recovery-calendar');
    const recover = calendar.getByRole('button', { name: 'Transcribe partial recording' });
    await recover.click();
    await calendar.getByText('Transcribing the partial recording…').waitFor();
    assert.equal(posted, true);
    assert.equal(await recover.count(), 0);
    Object.assign(event, { recovery_available: false, recovery_status: 'recovered', transcript_available: true, recovery_summary_available: true,
      notion_url: 'https://www.notion.so/stale' });
    await page.evaluate(() => window.testRecoveryCalendar.refresh());
    await calendar.getByText('Partial transcript ready. You can download the recovered files below.').waitFor();
    for (const name of ['Download partial video', 'Download partial transcript', 'Download partial notes']) {
      assert.equal(await calendar.getByRole('button', { name }).count(), 1);
    }
    await calendar.getByRole('button', { name: 'Download partial notes' }).click();
    const summaryLink = calendar.getByRole('link', { name: 'Open download' });
    await summaryLink.waitFor();
    assert.equal(await summaryLink.getAttribute('href'), download);
    assert.equal(await calendar.getByText('Failed', { exact: true }).count(), 1);
    assert.equal(await calendar.getByRole('button', { name: 'Send notes to Notion' }).count(), 0);
    assert.equal(await calendar.getByRole('link', { name: 'Open Notion notes' }).count(), 0);
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
});

test('public Google signup connects Calendar separately and isolates Recorder data between accounts', async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch(launchOptions);
  try {
    const page = await browser.newPage();
    const origin = `http://127.0.0.1:${server.address().port}`;
    const example = JSON.parse(await readFile(new URL('../../organization.example.json', import.meta.url), 'utf8'));
    await page.addInitScript(() => {
      window.fixtureScheduleMessages = [];
      addEventListener('message', event => {
        if (event.data?.type === 'REEL_MEETING_SCHEDULE') window.fixtureScheduleMessages.push(event.data);
      });
    });
    await page.route('**/organization.json', route => route.fulfill({
      json: { ...example, accountAccess: 'public', allowedEmailDomain: '', webBase: origin },
    }));
    await page.route('https://www.gstatic.com/firebasejs/**/firebase-app.js', route => route.fulfill({
      contentType: 'text/javascript', body: 'export function initializeApp() { return {}; }',
    }));
    await page.route('https://www.gstatic.com/firebasejs/**/firebase-auth.js', route => route.fulfill({
      contentType: 'text/javascript', body: `
        const auth = {};
        export function getAuth() { return auth; }
        export function onAuthStateChanged(_, callback) {
          window.setFakeUser = (uid, provider = 'google.com') => {
            auth.currentUser = uid ? { uid, email: uid + '@gmail.com', emailVerified: true,
              getIdToken: async () => 'token-' + uid, getIdTokenResult: async () => ({signInProvider: provider}) } : null;
            if (uid) sessionStorage.setItem('fixtureUser', uid);
            else sessionStorage.removeItem('fixtureUser');
            callback(auth.currentUser);
          };
          window.setFakeUser(sessionStorage.getItem('fixtureUser'));
        }
        export function signOut() { window.setFakeUser(null); }
        export class GoogleAuthProvider { setCustomParameters(parameters) { window.fixtureGoogleParameters = parameters; } }
        export function signInWithPopup() { window.setFakeUser('outside'); }`,
    }));
    const headers = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'authorization,content-type',
      'access-control-allow-methods': 'GET,POST' };
    await page.route('https://firestore.googleapis.com/**', route => route.fulfill({ json: {}, headers }));
    const requests = [];
    let authorized = false, selected = false;
    const event = { id: 'a'.repeat(64), title: 'Outside account notes', start: '2026-11-19T12:00:00Z',
      status: 'completed', capture_provider: 'cloud', transcript_available: true, summary_available: true };
    await page.route('https://accounts.google.com/o/oauth2/v2/auth?**', async route => {
      authorized = true;
      await route.fulfill({ status: 302, headers: { location: origin + '/notetaker?calendar_oauth=connected' } });
    });
    await page.route('https://meetings.northwind.example/calendar/**', async route => {
      const request = route.request();
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      assert.equal(request.headers().authorization, 'Bearer token-outside');
      const path = new URL(request.url()).pathname;
      requests.push(path);
      if (path.endsWith('/oauth/start')) {
        assert.equal(request.method(), 'POST');
        assert.deepEqual(request.postDataJSON(), {});
        return route.fulfill({
          json: { authorization_url: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture' }, headers,
        });
      }
      if (path.endsWith('/sources')) return route.fulfill({
        json: { sources: [{ id: 'primary', title: 'My calendar', primary: true }] }, headers,
      });
      if (path === '/calendar/connect') {
        assert.deepEqual(request.postDataJSON(), { calendar_ids: ['primary'] });
        selected = true;
      }
      if (path === '/calendar/disconnect') { authorized = false; selected = false; }
      return route.fulfill({ json: path === '/calendar/settings' ? {
        capabilities: { calendar: authorized, bot: true, calendar_oauth: true, calendar_authorized: authorized },
        config: selected ? { enabled: true, calendar_ids: ['primary'], consent_mode: 'ask' } : null,
        events: selected ? [event] : [],
      } : { meetings: [] }, headers });
    });
    let legacyDeliveryCalls = 0;
    await page.route('https://delivery.northwind.example/**', route => {
      legacyDeliveryCalls++;
      return route.fulfill({ status: 403, headers });
    });

    await page.goto(origin + '/notetaker');
    const signIn = page.getByRole('button', { name: 'Sign in with Google' });
    await signIn.waitFor();
    await page.evaluate(() => window.setFakeUser('blocked', 'password'));
    await page.waitForFunction(() => !sessionStorage.getItem('fixtureUser'));
    assert.equal(await page.locator('#workspace').isVisible(), false);
    await signIn.click();
    await page.getByRole('button', { name: 'Connect Google Calendar' }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.fixtureGoogleParameters), { prompt: 'select_account' });
    assert.equal(requests.includes('/calendar/sources'), false);
    await page.getByRole('button', { name: 'Connect Google Calendar' }).click();
    await page.getByRole('button', { name: 'Choose Google calendars' }).click();
    assert.equal(requests.filter(path => path === '/calendar/settings').length > 0, true);
    assert.equal(requests.includes('/calendar/connect'), false);
    assert.equal(new URL(page.url()).search, '');
    await page.getByRole('checkbox', { name: 'My calendar (primary)' }).check();
    await page.getByRole('button', { name: 'Save selected calendars' }).click();
    await page.getByRole('button', { name: 'Download notes' }).waitFor();
    await page.getByRole('button', { name: 'Reconnect Google Calendar' }).waitFor();
    assert.equal(await page.locator('[data-field="consent"]').inputValue(), 'ask');
    assert.equal(await page.getByRole('button', { name: 'Send notes to Notion' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.fixtureScheduleMessages), []);
    await page.getByRole('button', { name: 'Disconnect calendar' }).click();
    await page.getByRole('button', { name: 'Connect Google Calendar' }).waitFor();

    // Seed the pending rows before a signed-in recovery can see them.
    await page.evaluate(() => window.setFakeUser(null));
    await page.goto(origin + '/record?mode=meeting');
    await page.getByRole('button', { name: 'Start recording' }).waitFor();
    await page.locator('#sign-in').waitFor();
    await page.evaluate(async () => {
      const { library, C, publisher, store } = window.__reel;
      window.fixtureResumed = [];
      publisher.publish = (row, { expectedOwnerUID } = {}) => {
        window.fixtureResumed.push([row.recordingOwnerUID, expectedOwnerUID]);
        return Promise.resolve(true);
      };
      for (const uid of ['outside', 'other']) {
        const row = C.newRecording({ title: `Video for ${uid}`, createdAt: new Date(), upload: 'localOnly' });
        row.recordingNonce = C.newRecordingNonce();
        row.shareID = await C.ownerShareID(uid, row.recordingNonce);
        row.recordingOwnerUID = uid;
        row.captureState = 'finalizing';
        row.transcriptStatus = 'none';
        await library.update(row);
        await store.putFile(row.id, C.File.video, new Blob(['fixture'], {type: 'video/mp4'}));
        const pending = {...row, id: crypto.randomUUID(), title: `Pending for ${uid}`, captureState: 'complete', upload: 'pending'};
        pending.recordingNonce = C.newRecordingNonce();
        pending.shareID = await C.ownerShareID(uid, pending.recordingNonce);
        await library.update(pending);
      }
    });
    assert.equal(await page.getByRole('button', { name: /^Video for / }).count(), 0);
    assert.deepEqual(await page.evaluate(() => window.fixtureResumed), []);
    await page.evaluate(() => window.setFakeUser('outside'));
    await page.getByRole('button', { name: 'Video for outside' }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Video for other' }).count(), 0);
    await page.waitForFunction(() => window.fixtureResumed.length > 0);
    assert.deepEqual(await page.evaluate(() => window.fixtureResumed), [['outside', 'outside']]);
    const captureStates = () => page.evaluate(() => Object.fromEntries(window.__reel.library.list()
      .filter(row => row.title.startsWith('Video for')).map(row => [row.recordingOwnerUID, row.captureState])));
    assert.deepEqual(await captureStates(), { outside: 'recovered', other: 'finalizing' });
    await page.evaluate(() => window.setFakeUser('other'));
    await page.getByRole('button', { name: 'Video for other' }).waitFor();
    await page.waitForFunction(() => window.fixtureResumed.length > 1);
    assert.deepEqual(await page.evaluate(() => window.fixtureResumed), [['outside', 'outside'], ['other', 'other']]);
    assert.deepEqual(await captureStates(), { outside: 'recovered', other: 'recovered' });
    assert.equal(await page.getByRole('button', { name: 'Video for outside' }).count(), 0);
    await page.locator('#sign-out').click();
    await page.locator('#sign-in').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Video for other' }).count(), 0);
    assert.equal(legacyDeliveryCalls, 0);
  } finally {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  }
});
