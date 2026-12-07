import { drawAnnotations } from '/web/reel/core.js';

const api = window.reelDrawing;
const canvas = document.querySelector('canvas'), context = canvas.getContext('2d');
const tools = document.querySelector('.tools'), undo = document.querySelector('#undo'), clear = document.querySelector('#clear');
const limit = document.querySelector('#limit');
let strokes = [], stroke = null, pointer = null;
let tool = 'pen', color = '#ff453a';

function render() {
  const { width, height } = canvas.getBoundingClientRect();
  const scale = window.devicePixelRatio;
  const pixelsWide = Math.round(width * scale), pixelsHigh = Math.round(height * scale);
  if (canvas.width !== pixelsWide || canvas.height !== pixelsHigh) {
    canvas.width = pixelsWide;
    canvas.height = pixelsHigh;
  }
  context.setTransform(scale, 0, 0, scale, 0, 0);
  context.clearRect(0, 0, width, height);
  drawAnnotations(context, strokes, width, height);
  undo.disabled = clear.disabled = strokes.length === 0;
  limit.hidden = strokes.length < 64;
}

function append(event, final = false) {
  const bounds = canvas.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return;
  const clamp = value => Math.min(1, Math.max(0, value));
  const point = { x: clamp((event.clientX - bounds.left) / bounds.width), y: clamp((event.clientY - bounds.top) / bounds.height) };
  const points = stroke.points, last = points.at(-1);
  if (last && (last.x === point.x && last.y === point.y || !final &&
      Math.hypot((last.x - point.x) * bounds.width, (last.y - point.y) * bounds.height) < 2)) return;
  if (stroke.tool === 'arrow' && points.length > 1) points.pop();
  // Retain the endpoints of long freehand strokes while keeping IPC and encoder work bounded.
  if (points.length === 256) stroke.points = points.filter((_, index) => index % 2 === 0 || index === points.length - 1);
  stroke.points.push(point);
  api.update({ type: 'stroke', index: strokes.length - 1, stroke });
  render();
}

canvas.addEventListener('pointerdown', event => {
  if (pointer !== null || event.button !== 0 || strokes.length >= 64) return;
  canvas.setPointerCapture(event.pointerId);
  pointer = event.pointerId;
  stroke = { tool, color, points: [] };
  strokes.push(stroke);
  append(event);
});
canvas.addEventListener('pointermove', event => { if (event.pointerId === pointer) append(event); });
canvas.addEventListener('pointerup', event => {
  if (event.pointerId !== pointer) return;
  append(event, true);
  pointer = stroke = null;
});
canvas.addEventListener('lostpointercapture', event => {
  if (event.pointerId === pointer) pointer = stroke = null;
});

tools.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || pointer !== null) return;
  if (button.dataset.tool) tool = button.dataset.tool;
  else if (button.dataset.color) color = button.dataset.color;
  else if (button === undo) { strokes.pop(); api.update({ type: 'undo' }); render(); }
  else if (button === clear) { strokes = []; api.update({ type: 'clear' }); render(); }
  else if (button.id === 'done') api.done();
  for (const choice of tools.querySelectorAll('button[aria-pressed]')) {
    choice.setAttribute('aria-pressed', String(choice.dataset.tool === tool || choice.dataset.color === color));
  }
});
window.addEventListener('keydown', event => { if (event.key === 'Escape') api.done(); });
new ResizeObserver(render).observe(canvas);
window.addEventListener('resize', render);
api.restore(value => { strokes = structuredClone(value); render(); });
