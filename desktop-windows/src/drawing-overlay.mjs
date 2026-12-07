import { fileURLToPath } from 'node:url';

const URL_PATH = '/drawing/';
const preload = fileURLToPath(new URL('../drawing/preload.cjs', import.meta.url));
const TOOLS = new Set(['pen', 'highlighter', 'arrow']);
const boundedPoint = point => point && Number.isFinite(point.x) && Number.isFinite(point.y)
  && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1;

function validStroke(stroke) {
  return TOOLS.has(stroke?.tool) && typeof stroke.color === 'string' && /^#[\da-f]{6}$/i.test(stroke.color)
    && Array.isArray(stroke.points) && stroke.points.length > 0 && stroke.points.length <= 256
    && stroke.points.every(boundedPoint);
}

/** Open a separate Windows surface. It never receives the capture stream, HWND or account data. */
export function createDrawingOverlay({ BrowserWindow, origin, getDrawingTarget }, { hwnd, sourceId, strokes, onStrokes, onClose }) {
  const url = origin + URL_PATH;
  // Keep Chromium's native size unconstrained so Win32 can size this borderless window.
  const window = new BrowserWindow({ show: false, frame: false, transparent: true, thickFrame: false,
    hasShadow: false, skipTaskbar: true, fullscreenable: false,
    title: 'Recorder AI drawing', webPreferences: { preload, partition: 'reel-drawing', sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const contents = window.webContents;
  const handle = window.getNativeWindowHandle();
  const overlayHwnd = (handle.length >= 8 ? handle.readBigUInt64LE() : handle.readUInt32LE()).toString();
  window.removeMenu();
  window.setContentProtection(true);
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  let closed = false, timer, targetWasForeground = false;
  let marks = [...strokes];

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (!window.isDestroyed()) window.destroy();
    onClose();
  }
  window.on('closed', close);
  window.on('unresponsive', close);
  contents.on('render-process-gone', close);

  const fromOverlay = event => !closed && event.senderFrame === contents.mainFrame && event.senderFrame.url === url;
  contents.ipc.on('reel-drawing:change', (event, change) => {
    if (!fromOverlay(event)) return;
    if (change?.type === 'undo' && marks.length) marks = marks.slice(0, -1);
    else if (change?.type === 'clear') marks = [];
    else if (change?.type === 'stroke' && Number.isInteger(change.index) && change.index >= 0 && change.index < 64
      && (change.index === marks.length || change.index === marks.length - 1) && validStroke(change.stroke)) {
      const { tool, color, points } = change.stroke;
      marks = [...marks.slice(0, change.index), { tool, color, points: points.map(({ x, y }) => ({ x, y })) }];
    } else return;
    onStrokes(marks);
  });
  contents.ipc.on('reel-drawing:done', event => { if (fromOverlay(event)) close(); });

  async function follow() {
    if (closed) return;
    const target = await getDrawingTarget(hwnd, overlayHwnd);
    if (closed) return;
    // The overlay may hold focus while drawing, or the target may hold it after an Alt+Tab.
    if (target && (target.foreground || window.isFocused())) {
      const visible = window.isVisible();
      if (!visible) window.showInactive();
      if (!visible || target.foreground && !targetWasForeground) window.moveAbove(sourceId);
    } else if (window.isVisible()) window.hide();
    targetWasForeground = target?.foreground === true;
    timer = setTimeout(() => { void follow().catch(close); }, 40);
  }
  const ready = Promise.resolve().then(async () => {
    try {
      if (closed) return;
      await window.loadURL(url);
      if (closed) return;
      contents.send('reel-drawing:restore', strokes);
      await follow();
    } catch (error) {
      if (closed) return;
      close();
      throw error;
    }
  });
  return { close, ready };
}
