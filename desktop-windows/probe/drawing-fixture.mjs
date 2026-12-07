import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';

const run = promisify(execFile);

// Hosted Windows has no sound device. Preserve real getUserMedia for the exact
// selected HWND's video and use a synthetic track only for the unavailable audio.
export function windowWithSyntheticAudio(BrowserWindow, stage) {
  return function SyntheticAudioWindow(options) {
    const window = new BrowserWindow(options);
    window.webContents.on('console-message', ({ message }) => {
      if (message.startsWith('Drawing fixture ')) stage(message.slice('Drawing fixture '.length));
    });
    const loadURL = window.loadURL.bind(window);
    window.loadURL = async url => {
      await loadURL(url);
      await window.webContents.executeJavaScript(`(() => {
        const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        const DeviceAudioContext = globalThis.AudioContext;
        globalThis.AudioContext = class extends DeviceAudioContext {
          constructor(options) { super({ ...options, sinkId: { type: 'none' } }); }
        };
        navigator.mediaDevices.getUserMedia = async ({ video, audio }) => {
          if (!video?.mandatory?.chromeMediaSourceId || !audio?.mandatory) throw Error('Expected exact-window capture');
          console.info('Drawing fixture acquiring native window video');
          const display = await getUserMedia({ video, audio: false });
          console.info('Drawing fixture starting silent-sink audio');
          const context = globalThis.fixtureAudio = new AudioContext();
          const output = context.createMediaStreamDestination();
          const tone = context.createOscillator();
          tone.connect(output); tone.start();
          await context.resume();
          display.addTrack(output.stream.getAudioTracks()[0]);
          console.info('Drawing fixture delivered native video and synthetic audio');
          return display;
        };
      })()`);
    };
    return window;
  };
}

async function nativeClick({ x, y }) {
  const command = `Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class ReelDrawingInput {
    [DllImport("user32.dll")] public static extern bool SetPhysicalCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, System.UIntPtr extra);
    [DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
}
'@
if (![ReelDrawingInput]::SetPhysicalCursorPos(${x}, ${y})) { throw 'Could not move test pointer' }
[ReelDrawingInput]::mouse_event(2, 0, 0, 0, [UIntPtr]::Zero)
Start-Sleep -Milliseconds 120
[ReelDrawingInput]::mouse_event(4, 0, 0, 0, [UIntPtr]::Zero)
if ([ReelDrawingInput]::GetForegroundWindow() -eq [IntPtr]::Zero) { 'none' } else { 'present' }`;
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 8000 });
  return stdout.trim();
}

export async function exerciseDrawing({ BrowserWindow, fixtureWindow, manualController, ownerUserID, getTarget, stage, allowHostedFocus }) {
  stage('opening the drawing overlay');
  await fixtureWindow.webContents.executeJavaScript(`
    globalThis.clickCount = 0;
    document.addEventListener('click', () => clickCount++);
    globalThis.moveMarker = document.body.appendChild(document.createElement('div'));
    moveMarker.style.cssText = 'position:fixed;left:3%;top:53%;width:5%;height:5%;background:white;display:none';
  `);
  const clicks = () => fixtureWindow.webContents.executeJavaScript('clickCount');
  const getBounds = async window => (await getTarget(window)).bounds;
  let hostedFocus = null;
  const open = async () => {
    fixtureWindow.show();
    const initialTarget = await getTarget(fixtureWindow);
    assert.ok(initialTarget, 'Win32 returned physical bounds for the selected window');
    let foregroundWindow;
    if (!hostedFocus && !initialTarget.foreground) {
      fixtureWindow.moveTop();
      const { bounds } = initialTarget;
      foregroundWindow = await nativeClick({ x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) });
    }
    const activated = await getTarget(fixtureWindow);
    if (!activated?.foreground && allowHostedFocus && !hostedFocus) {
      hostedFocus = { foregroundWindow, selectedWindowForeground: false };
      stage(`using hosted ARM64 fixture focus (${JSON.stringify(hostedFocus)})`);
      allowHostedFocus();
    }
    await manualController.setDrawing(ownerUserID, true);
    const overlay = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'Recorder AI drawing');
    assert.ok(overlay, 'The drawing surface opened');
    const deadline = Date.now() + 1500;
    while (!overlay.isDestroyed() && !overlay.isVisible() && Date.now() < deadline) await wait(50);
    if (overlay.isDestroyed() || !overlay.isVisible()) {
      const pair = overlay.isDestroyed() ? null : await getTarget(fixtureWindow, overlay);
      assert.fail(`The drawing surface did not appear (${JSON.stringify({ initialTarget, activated, pair, fixtureFocused: fixtureWindow.isFocused() })})`);
    }
    return overlay;
  };
  let overlay = await open();
  async function send(type, x, y, extra = {}) {
    if (!hostedFocus) { overlay.webContents.sendInputEvent({ type, x, y, ...extra }); return; }
    const debuggerSession = overlay.webContents.debugger;
    if (!debuggerSession.isAttached()) debuggerSession.attach('1.3');
    const eventType = { mouseDown: 'mousePressed', mouseMove: 'mouseMoved', mouseUp: 'mouseReleased' }[type];
    await debuggerSession.sendCommand('Input.dispatchMouseEvent', { type: eventType, x, y,
      button: type === 'mouseMove' ? 'none' : 'left', buttons: type === 'mouseUp' ? 0 : 1, clickCount: extra.clickCount ?? 0 });
  }
  async function button(selector) {
    const { x, y } = await overlay.webContents.executeJavaScript(`(() => {
      const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    })()`);
    await send('mouseDown', x, y, { button: 'left', clickCount: 1 });
    await send('mouseUp', x, y, { button: 'left', clickCount: 1 });
    await wait(160);
  }
  async function line(x1, y, x2) {
    const [width, height] = overlay.getContentSize(), start = Math.round(x1 * width), end = Math.round(x2 * width), top = Math.round(y * height);
    await send('mouseDown', start, top, { button: 'left', clickCount: 1 });
    for (let i = 1; i <= 6; i++) {
      await send('mouseMove', Math.round(start + (end - start) * i / 6), top, { modifiers: ['leftButtonDown'] });
      await wait(30);
    }
    await send('mouseUp', end, top, { button: 'left', clickCount: 1 });
    await wait(900);
  }
  const before = await getBounds(fixtureWindow);
  const hit = { x: Math.round(before.x + before.width * .15), y: Math.round(before.y + before.height * .4) };
  if (!hostedFocus) {
    stage('checking that drawing intercepts Windows input');
    const beforeDrawingClick = await clicks();
    await nativeClick(hit);
    assert.equal(await clicks(), beforeDrawingClick, 'Drawing intercepted the physical click');
    assert.ok(overlay.isFocused(), 'The physical click reached the drawing overlay');
    await button('#undo');
  }
  await line(.12, .26, .39);
  stage('moving the recorded window');
  const position = fixtureWindow.getBounds();
  fixtureWindow.setBounds({ ...position, x: position.x + 67, y: position.y + 35 });
  await wait(500);
  const after = await getBounds(fixtureWindow);
  assert.notEqual(after.x, before.x);
  assert.deepEqual(await getBounds(overlay), after, 'Overlay followed the selected window in physical pixels');
  await fixtureWindow.webContents.executeJavaScript('moveMarker.style.display = "block"');
  await wait(900);
  await button('[data-tool="highlighter"]');
  await button('.yellow');
  await line(.15, .34, .37);
  await button('[data-tool="arrow"]');
  await button('.blue');
  await line(.66, .68, .9);
  await button('#undo');
  await wait(900);
  stage('pausing and resuming the encoder');
  await manualController.setPaused(ownerUserID, true);
  assert.ok(overlay.isDestroyed(), 'Pause closes the drawing surface');
  await wait(900);
  await manualController.setPaused(ownerUserID, false);
  overlay = await open();
  overlay.focus();
  const dpi = await overlay.webContents.executeJavaScript('window.devicePixelRatio');
  assert.ok(dpi > 1, `Expected scaled drawing surface, observed ${dpi}`);
  await button('#clear');
  await wait(900);
  await button('#done');
  assert.ok(overlay.isDestroyed(), 'Done destroyed the input surface');
  if (!hostedFocus) {
    stage('checking that Windows input is restored');
    fixtureWindow.focus();
    const beforeNormalClick = await clicks();
    await nativeClick({ x: hit.x + after.x - before.x, y: hit.y + after.y - before.y });
    assert.equal(await clicks(), beforeNormalClick + 1, 'Click returned to the selected window');
  }
  await wait(800);
  return { dpi, before, after, clickRestored: !hostedFocus, pauseResumed: true, ...(hostedFocus ? { hostedFocus } : {}) };
}
