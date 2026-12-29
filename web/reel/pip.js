// The floating camera bubble + recording controls, in a Document Picture-in-Picture window
// (always on top of other apps, like the Mac app's BubbleWindow + ControlBarWindow). When the
// whole screen is recorded, this window is captured where the user put it, so the bubble shows
// up in the video at its on-screen position (as on the Mac). For window/tab recordings the
// encoder composites the camera in the corner instead.

export function pipSupported() { return "documentPictureInPicture" in window; }

const CSS = `
  html, body { margin: 0; height: 100%; background: var(--reel-media-canvas); overflow: hidden; font: 13px var(--reel-font-ui); color: var(--reel-media-text); }
  :root { color-scheme: dark; --reel-focus: var(--reel-media-accent); }
  .wrap { position: relative; width: 100%; height: 100%; display: grid; place-items: center; }
  video, canvas.cam { width: min(100vw, 100vh); height: min(100vw, 100vh); border-radius: 50%; object-fit: cover; transform: scaleX(-1); background: var(--reel-media-surface); }
  .nocam { width: min(100vw, 100vh); height: min(100vw, 100vh); border-radius: 50%; background: var(--reel-media-surface); display: grid; place-items: center; color: var(--reel-media-text-muted); }
  .bar { position: absolute; left: 0; right: 0; bottom: 0; display: flex; gap: 6px; justify-content: center; align-items: center;
         padding: 8px; flex-wrap: wrap; background: linear-gradient(transparent, color-mix(in srgb, var(--reel-media-black) 75%, transparent)); opacity: 0; transition: opacity .15s; }
  body:hover .bar, body.always .bar, body.countdown .bar, body.paused .bar, .bar:focus-within { opacity: 1; }
  .bar button { border: 0; border-radius: 999px; padding: 6px 10px; font: inherit; font-weight: 600; cursor: pointer; background: var(--reel-media-text); color: var(--reel-media-ink); }
  .bar button.stop { background: var(--reel-recording); color: var(--reel-on-recording); }
  .bar .time { font-family: var(--reel-font-mono); font-variant-numeric: tabular-nums; padding: 0 4px; text-shadow: 0 1px 2px var(--reel-media-black); }
  .count { position: absolute; inset: 0; display: none; place-items: center; font-family: var(--reel-font-mono); font-size: 30vmin; font-weight: 700; text-shadow: 0 2px 12px var(--reel-media-black); }
  body.countdown .count { display: grid; }
  .live-badge { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); padding: 4px 10px; border-radius: 999px; background: var(--reel-media-surface); color: var(--reel-media-text); font-weight: 700; white-space: nowrap; }
  body.recording .live-badge { background: var(--reel-recording); color: var(--reel-on-recording); }
  body.countdown .live-badge { display: none; }
  body.compact .live-badge { position: static; transform: none; padding: 4px; }
  body.compact .wrap > .nocam { display: none; }
  body.compact .wrap > .nocam:only-child { display: grid; width: 100%; height: 100%; border-radius: 0; color: var(--reel-media-text); }
  body.compact .bar { position: static; opacity: 1; background: none; flex-wrap: nowrap; gap: 4px; padding: 4px; }
  .bar.confirming { opacity: 1; background: var(--reel-media-surface); }
  .bar.confirming span { text-align: center; font-weight: 600; }
  body.compact .bar button { padding-inline: 7px; }
  @media (max-width: 260px) {
    .wrap > .nocam:not(:only-child) { color: transparent; }
    .bar { gap: 4px; padding: 5px; }
    .bar button { padding: 5px 7px; }
  }
  body.compact.countdown .bar { visibility: hidden; }
`;

/**
 * Opens the bubble. `stream` is the (processed) camera stream or null (controls only).
 * Returns a controller, or null if PiP is unavailable.
 */
export async function openBubble({ stream, size = 220, compactControls = false, handlers }) {
  if (!pipSupported()) return null;
  const win = await window.documentPictureInPicture.requestWindow({ width: compactControls ? 440 : size, height: compactControls ? 54 : size, disallowReturnToOpener: true });
  const doc = win.document;
  const theme = doc.createElement("link");
  theme.rel = "stylesheet";
  theme.href = new URL("../theme.css?v=20261210-brand", import.meta.url).href;
  doc.head.appendChild(theme);
  const style = doc.createElement("style"); style.textContent = CSS; doc.head.appendChild(style);
  doc.title = compactControls ? "Tab recording" : "Recorder AI";
  doc.body.classList.toggle("compact", compactControls);
  const wrap = doc.createElement("div"); wrap.className = "wrap";
  let media;
  if (stream) {
    media = doc.createElement("video");
    media.muted = true; media.autoplay = true; media.playsInline = true; media.srcObject = stream;
  } else {
    media = doc.createElement("div"); media.className = "nocam"; media.textContent = "Reel";
  }
  wrap.appendChild(media);
  const count = doc.createElement("div"); count.className = "count"; wrap.appendChild(count);
  const bar = doc.createElement("div"); bar.className = "bar";
  const badge = doc.createElement("span"); badge.className = "live-badge"; badge.setAttribute("role", "status"); badge.textContent = "Starting…";
  const time = doc.createElement("span"); time.className = "time"; time.textContent = "0:00";
  const pause = doc.createElement("button"); pause.textContent = "Pause"; pause.title = "Pause / resume";
  const draw = doc.createElement("button"); draw.textContent = "Draw"; draw.title = "Open drawing preview"; draw.hidden = true;
  const restart = doc.createElement("button"); restart.textContent = "Restart"; restart.title = "Discard this take and start again";
  restart.hidden = !handlers.onRestart;
  const stop = doc.createElement("button"); stop.textContent = "Stop"; stop.className = "stop"; stop.title = "Stop recording";
  const cancel = doc.createElement("button"); cancel.textContent = "✕"; cancel.title = "Cancel (discard)";
  if (compactControls) bar.appendChild(badge);
  else wrap.appendChild(badge);
  restart.disabled = pause.disabled = stop.disabled = true;
  bar.append(time, pause, draw, restart, stop, cancel);
  const controls = [...bar.children];
  const question = doc.createElement("span");
  question.textContent = "Discard this take?";
  question.setAttribute("role", "alert");
  const keep = doc.createElement("button"); keep.textContent = "Keep take";
  const confirm = doc.createElement("button"); confirm.textContent = "Restart"; confirm.className = "stop";
  function restoreControls() {
    bar.classList.remove("confirming");
    bar.replaceChildren(...controls);
  }
  restart.addEventListener("click", () => {
    bar.classList.add("confirming");
    bar.replaceChildren(question, keep, confirm);
    keep.focus();
  });
  keep.addEventListener("click", () => { restoreControls(); restart.focus(); });
  confirm.addEventListener("click", () => {
    if (restart.disabled || !bar.contains(confirm)) return;
    restoreControls();
    handlers.onRestart();
  });
  wrap.appendChild(bar);
  doc.body.appendChild(wrap);
  pause.addEventListener("click", () => handlers.onPause && handlers.onPause());
  draw.addEventListener("click", () => handlers.onDraw?.());
  // The click happens in this window, so the clipboard write must use this window's navigator.
  stop.addEventListener("click", () => handlers.onStop && handlers.onStop(win.navigator));
  cancel.addEventListener("click", () => handlers.onCancel && handlers.onCancel());
  let waitingForLink = false;
  doc.addEventListener("keydown", (e) => {
    if (bar.contains(keep)) {
      if (e.key === "Escape") keep.click();
      return;
    }
    if (!waitingForLink) handlers.onKey?.(e, win.navigator);
  });
  win.addEventListener("pagehide", () => { if (!waitingForLink) handlers.onClose?.(); });
  if (stream) media.play().catch(() => {});

  return {
    win,
    waitForLink() {
      waitingForLink = true;
      if (media.tagName === "VIDEO") media.srcObject = null;
      const message = doc.createElement("div");
      message.className = "nocam";
      message.textContent = "Preparing share link…";
      wrap.replaceChildren(message);
    },
    showShareResult(message) {
      const status = wrap.querySelector(".nocam");
      status.setAttribute("role", "status");
      status.textContent = message;
      // Give Chrome a chance to commit the native clipboard before destroying this document.
      win.setTimeout(() => win.close(), 1000);
    },
    setStream(s) { if (media.tagName === "VIDEO") { media.srcObject = s; media.play().catch(() => {}); } },
    countdown(n) { doc.body.classList.toggle("countdown", n > 0); count.textContent = n > 0 ? String(n) : ""; },
    setState({ phase, elapsed, canDraw }) {
      for (const state of ["paused", "recording", "preparing"]) doc.body.classList.toggle(state, phase === state);
      const status = { countdown: "Starting…", preparing: "Starting…", recording: "Recording", paused: "Paused", finishing: "Saving…" }[phase] || "Ready";
      if (badge.textContent !== status) badge.textContent = status;
      restart.disabled = pause.disabled = stop.disabled = phase !== "recording" && phase !== "paused";
      if (restart.disabled && bar.contains(keep)) restoreControls();
      pause.textContent = phase === "paused" ? "Resume" : "Pause";
      if (canDraw !== undefined) draw.hidden = !canDraw;
      const s = Math.floor(elapsed || 0);
      time.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
    },
    close() { try { win.close(); } catch {} },
  };
}
