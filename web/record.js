// Reel browser recorder (/record): Chrome and Edge on Windows (and macOS). Flow ported from
// Sources/Reel/RecorderController.swift: start → pick screen/window/tab → countdown (capture
// warms up, live upload starts) → record with live segment upload → pause/resume → stop
// (link copied immediately, plays within seconds) / cancel / restart → video.mp4 assembled
// locally → background upload. Recordings live in IndexedDB; an interrupted one is rebuilt on
// the next visit.
import { mountMeetingCalendar } from "./meeting-calendar.js?v=20261229-turns";
import { organization, organizationStorageKey, publicSignup } from "./organization.js?v=20261202-notetaker-entry";
import * as C from "./reel/core.js?v=20261229-turns";
import * as store from "./reel/store.js?v=20261204-tab-share";
import { transcribeMeeting } from "./reel/meeting-transcription.js?v=20261228-cuts";
import { cutMP4, keepRanges } from "./reel/fmp4.js?v=20261228-cuts";
import { whisperLanguageOptions } from "./reel/whisper-languages.js?v=20261126-language";
import { deliverMeeting, listDeliveryCalendar } from "./reel/meeting-delivery.js?v=20261119-choice1";
import { transcribeCloudMeeting, summarizeCloudMeeting } from "./reel/cloud-meeting-speech.js?v=20261229-turns";
import { googleAccountLabel, googleSignInProvider, loadAuth, observeReelAccount, CLOUD_CONFIG, EMU, sessionSnapshot } from "./reel/firebase.js?v=20261121-public-signup";
import { Library, Publisher, APP } from "./reel/publisher.js?v=20261217-shared-transcript";
import { CaptureSession, captureSupported, pickDisplay, openCamera, openMic, pickDevice, modeForSurface } from "./reel/capture.js?v=20261228-video";
import { chooseRecordingRegion } from "./reel/region-picker.js";
import { createAnnotationPanel } from "./reel/annotation-panel.js?v=20261126-drawing";
import { createPreview } from "./reel/preview.js?v=20261228-video";
import { openBubble, pipSupported } from "./reel/pip.js?v=20261228-restart";
import { createCameraEffect, effectsSupported, preloadEffects } from "./reel/effects.js?v=20261228-frames";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const query = new URLSearchParams(location.search);
const tabEntry = query.get("source") === "tab";
const notetakerCapture = document.querySelector('meta[name="reel-capture-url"]')?.content === "/notetaker/record";
const meetingEntry = notetakerCapture || query.get("mode") === "meeting";
const desktopDownload = document.querySelector("#account a[data-recorder-download]");
if (desktopDownload && organization?.recorderDownloadURL) desktopDownload.href = organization.recorderDownloadURL;
if (notetakerCapture && desktopDownload) {
  desktopDownload.href = organization?.notetakerDownloadURL || "https://github.com/rocketshiphq/notetaker-ai/releases/latest";
  desktopDownload.textContent = "Download Notetaker for Mac";
} else if (desktopDownload) {
  const platform = navigator.platform || navigator.userAgentData?.platform || "";
  desktopDownload.textContent = /^Win/i.test(platform) ? "Download Recorder AI for Windows"
    : /^(Mac|Darwin)/i.test(platform) && navigator.maxTouchPoints <= 1 ? "Download Recorder AI for Mac" : "Recorder AI for Desktop";
}
const extensionEntry = tabEntry && query.get("entry") === "extension";
let toolbarOptions = null;
let toolbarSetup = null;
let toolbarStopRequested = false;

function reportToolbar(state, message = "") {
  if (!extensionEntry) return;
  const data = document.documentElement.dataset;
  data.reelExtensionError = message;
  data.reelExtensionState = state;
}
const recorderHome = $("recorder-home").getAttribute("href");
const isMeeting = () => !tabEntry && !publicSignup && $("recording-kind").value === "meeting";

// ---------------------------------------------------------------- settings (localStorage, ReelSettings subset)

const SETTINGS_KEY = organizationStorageKey("reel-settings");
function readSettings() {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    return stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  } catch { return {}; }
}
const savedSettings = readSettings();
const settings = C.decodeSettings(savedSettings);
function tabAudioMode(mic, tabSound) {
  return mic ? (tabSound ? "micAndSystem" : "micOnly") : (tabSound ? "systemOnly" : "none");
}
if (tabEntry && !extensionEntry) {
  // A new tab-only capture starts with the tab's own audio. Respect existing user choices.
  if (!savedSettings.audio) settings.audio = "systemOnly";
  if (query.get("mic") === "off") settings.audio = tabAudioMode(false, C.usesSystem(settings.audio));
  if (query.get("camera") === "off") settings.cameraEnabled = false;
  if (query.get("share") === "off") settings.autoUpload = false;
}
// A toolbar launch only overrides devices for this visit. The native picker
// still determines which window or screen the user actually shares.
const screenEntry = query.get("source") === "screen" && query.get("entry") === "extension";
if (screenEntry) {
  settings.mode = "screen";
  settings.cameraEnabled = query.get("camera") === "on";
  settings.audio = tabAudioMode(query.get("mic") === "on", query.get("sound") === "on");
}
// Use the window default only until the user makes an explicit audio choice.
let useWindowAudioDefault = !screenEntry && !tabEntry && !savedSettings.audio;
function applyAudioDefault() {
  if (useWindowAudioDefault) settings.audio = settings.mode === "window" ? "micAndSystem" : "micOnly";
}
applyAudioDefault();
let sharePreferenceGeneration = 0, copyPreferenceGeneration = 0;
function saveSettings(...keys) {
  if (keys.includes("autoUpload") && !settings.autoUpload) sharePreferenceGeneration++;
  if (keys.includes("copyLinkOnStop") && !settings.copyLinkOnStop) copyPreferenceGeneration++;
  // A native launch can turn devices or sharing off for one visit. Persist only deliberate edits.
  const stored = readSettings();
  for (const key of keys) stored[key] = settings[key];
  writeSettings(stored);
}
function writeSettings(stored) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(stored)); } catch {}
}
function captureMode() { return tabEntry ? "screen" : settings.mode; }

// ---------------------------------------------------------------- UI helpers

let toastTimer = null;
function toast(text, isError = false) {
  const t = $("toast");
  t.textContent = text; t.className = "toast" + (isError ? " error" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, isError ? 7000 : 3500);
}
function notify(title, body, url) {
  if (!document.hidden || !("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body: url ? body + "\n" + url : body, icon: new URL("./favicon.svg?v=20261210-brand", import.meta.url).href });
    n.onclick = () => { window.focus(); n.close(); };
  } catch {}
}
let copyRequest = 0;
let receiptRecording = null;
let dismissedReceipt = false;
function resetReceipt() {
  receiptRecording = null;
  dismissedReceipt = false;
  $("last").hidden = true;
  $("last-title").textContent = "";
  $("last-thumb").hidden = true;
  $("last-thumb").removeAttribute("src");
  $("last-link").removeAttribute("href");
  $("last-link").textContent = "";
  $("last-copy").hidden = $("last-link").hidden = true;
}
function beginReceipt(recording) {
  resetReceipt();
  receiptRecording = recording;
  $("last-title").textContent = recording.title;
  $("last-status").textContent = "Saving recording…";
  $("last").hidden = false;
  thumbURL(recording).then(url => {
    if (url && receiptRecording === recording) {
      $("last-thumb").src = url;
      $("last-thumb").hidden = false;
    }
  });
}
function linkCopied() {
  $("last-status").textContent = "Link copied";
  $("last-link").hidden = $("last-copy").hidden = !!receiptRecording;
}
$("last-dismiss").addEventListener("click", () => { dismissedReceipt = true; $("last").hidden = true; });
$("last-library").addEventListener("click", () => {
  dismissedReceipt = true;
  $("last").hidden = true;
  if (tabEntry) showTabLibrary(true);
  const row = receiptRecording && $("list").querySelector(`[data-id="${CSS.escape(receiptRecording.id)}"]`);
  (row || $("local-recordings")).scrollIntoView({ block: "center" });
  row?.querySelector("button")?.focus({ preventScroll: true });
});
async function copyText(text, nav = navigator, request = ++copyRequest) {
  if (request !== copyRequest) return false;
  showLastLink(text, false);
  for (const target of new Set([nav, navigator])) {
    if (request !== copyRequest || $("last-link").textContent !== text) return false;
    try {
      await target.clipboard.writeText(text);
      if (request === copyRequest && $("last-link").textContent === text) linkCopied();
      return true;
    } catch { /* Another focused window may have clipboard access. */ }
  }
  if (request === copyRequest && $("last-link").textContent === text) {
    showLastLink(text);
    $("last-status").textContent = "Share link ready. Couldn’t copy it.";
  }
  return false;
}
// Start the clipboard operation during the click, then supply the verified share URL.
function pendingLinkCopy(nav = navigator) {
  const request = ++copyRequest;
  let resolveData, rejectData, write;
  // Chrome propagates the floating Stop click to its opener. The recorder document
  // outlives the floating window, including while macOS finishes updating the pasteboard.
  const clipboard = navigator.clipboard || nav?.clipboard;
  if (clipboard?.write && typeof ClipboardItem !== "undefined") {
    const data = new Promise((resolve, reject) => { resolveData = resolve; rejectData = reject; });
    data.catch(() => {}); // A denied clipboard request may never consume its item.
    try {
      write = clipboard.write([new ClipboardItem({ "text/plain": data })]).then(() => true, () => false);
    } catch { /* Older browsers use writeText when the link is ready. */ }
  }
  return {
    cancel() { rejectData?.(new Error("No share link was created.")); },
    async ready(url) {
      if (request !== copyRequest) { this.cancel(); return; }
      showLastLink(url, false);
      resolveData?.(new Blob([url], { type: "text/plain" }));
      const copied = write && await write;
      if (request !== copyRequest || $("last-link").textContent !== url) return;
      if (copied) { linkCopied(); return true; }
      return copyText(url, nav, request);
    },
  };
}

function showLastLink(url, manual = true) {
  if (!receiptRecording || C.shareURL(receiptRecording, CLOUD_CONFIG) !== url) resetReceipt();
  $("last").hidden = dismissedReceipt;
  $("last-status").textContent = manual ? "Share link ready" : "Copying link…";
  $("last-link").href = url;
  $("last-link").textContent = url;
  $("last-link").hidden = $("last-copy").hidden = !manual && !!receiptRecording;
}
$("last-copy").addEventListener("click", () => copyText($("last-link").href));

// ---------------------------------------------------------------- auth (Firebase Auth, same project and rules as the Mac app)

let auth = null, am = null, user = null;
let authGeneration = 0;
let signInRequested = false;
const verifiedAuthChanges = new EventTarget();
function visibleToCurrentAccount(recording) {
  return C.canViewLocalRecording(recording, user?.uid, publicSignup);
}
function clearPublicAccountDetails() {
  annotations.reset();
  $("list").replaceChildren();
  resetReceipt();
  $("toast").hidden = true;
  for (const id of ["share-dialog", "trim-dialog", "cut-dialog", "meeting-notes-dialog", "play-dialog"]) {
    if ($(id).open) $(id).close("account-changed");
  }
  for (const url of thumbURLs.values()) if (url) URL.revokeObjectURL(url);
  thumbURLs.clear();
}
let authReady;
let libraryReady;
const authReadyPromise = new Promise((r) => { authReady = r; });
const session = {
  async session() {
    await authReadyPromise;
    const snapshot = sessionSnapshot(user), generation = authGeneration;
    return snapshot && { ...snapshot, isCurrent: () => user?.uid === snapshot.uid && authGeneration === generation };
  },
};
async function signIn() {
  if (!am || !auth) {
    toast("Google sign-in is unavailable right now. Your recording is saved in this browser.", true);
    return;
  }
  signInRequested = true;
  $("auth-msg").hidden = true;
  try {
    // Keep the recording page and its local data open through account selection.
    const result = await am.signInWithPopup(auth, googleSignInProvider(am));
    const uid = result?.user?.uid || user?.uid;
    // The verified-account observer may finish after the Google popup returns.
    if (uid && user?.uid !== uid && auth.currentUser?.uid === uid) {
      await new Promise(resolve => {
        const done = () => {
          clearTimeout(timer);
          verifiedAuthChanges.removeEventListener("settled", done);
          resolve();
        };
        const timer = setTimeout(done, 10000);
        verifiedAuthChanges.addEventListener("settled", done);
      });
    }
    return uid && user?.uid === uid ? uid : null;
  } catch (e) {
    if (e?.code !== "auth/popup-closed-by-user" && e?.code !== "auth/cancelled-popup-request") {
      toast(tabEntry ? "Sign-in failed. Your recording is still saved in this browser." : "Sign-in failed. Try again.", true);
    }
    signInRequested = false;
  }
}

async function initAuth() {
  try {
    ({ auth, am } = await loadAuth());
  } catch (e) {
    $("sign-in").hidden = true;
    if (!tabEntry) {
      $("auth-msg").textContent = organization
        ? "Couldn't load sign-in. Recordings are kept in this browser until you can sign in."
        : "Recordings are saved in this browser. Download a copy to keep it.";
      $("auth-msg").hidden = false;
    }
    authReady(); return;
  }
  observeReelAccount(am, auth, (u, candidate) => {
    if (!u && candidate) {
      if (!tabEntry || signInRequested) {
        $("auth-msg").textContent = `Sign in with ${googleAccountLabel} to save online.`;
        $("auth-msg").hidden = false;
      }
      am.signOut(auth).catch(() => {});
      signInRequested = false;
    } else if (u) {
      $("auth-msg").hidden = true;
      signInRequested = false;
    }
    if (user?.uid !== u?.uid) {
      authGeneration++;
      clearPublicAccountDetails();
      clearNotesView();
      if (user?.uid) {
        $("meeting-title").value = "";
        $("meeting-attendees").value = "";
        resetDeliveryInvites();
      }
      resetMeetingHints();
      endCaptions("discard");
      copyRequest++;
    }
    user = u;
    if (u || candidate || !auth.currentUser) verifiedAuthChanges.dispatchEvent(new Event("settled"));
    const generation = authGeneration;
    $("user").textContent = u ? (u.displayName || u.email) : "";
    $("sign-in").hidden = !!u || tabEntry; $("sign-out").hidden = !u;
    authReady();
    renderList();
    if (u) libraryReady.then(async () => {
      if (publicSignup && generation !== authGeneration) return;
      if (publicSignup) await resumeRecordings(u.uid, generation);
      if (!publicSignup || generation === authGeneration) await publisher.syncCloudLibrary();
      resumeMeetingDelivery();
    }).catch((e) => { if (!publicSignup || generation === authGeneration) toast(e.message, true); });
    if (isMeeting()) loadDeliveryInvites();
  });
  $("sign-in").addEventListener("click", signIn);
  $("sign-out").addEventListener("click", () => am.signOut(auth).catch(() => {}));
}

// ---------------------------------------------------------------- library + publisher

const library = new Library();
const publisher = new Publisher({
  library, auth: session, settings: () => settings, cfg: CLOUD_CONFIG,
  ui: { toast, notify, copy: (text, nav) => copyText(text, nav) },
});
window.__reel = { library, publisher, store, C, processRecording, state: () => R };   // for tests and debugging

// ---------------------------------------------------------------- recorder state (RecorderController)

let captureAttempt = 0;
const R = { phase: "idle", session: null, recording: null, log: null, uploader: null, writes: Promise.resolve(),
  bubble: null, camStream: null, camEffect: null, display: null, mic: null, region: null, unlock: null, stoppedAt: 0, liveUpload: false, cancelCountdown: false, countdownError: null,
  drawingOpened: false, drawingBusy: false };
const annotations = createAnnotationPanel($("draw-dialog"), (strokes) => R.session?.setAnnotations(strokes));
function canDraw() {
  return annotations.supported && !!R.display && visibleToCurrentAccount(R.recording) && !C.isMeeting(R.recording)
    && (R.phase === "recording" || R.phase === "paused");
}

const idleTitle = document.title;
const savingMessage = "Saving… Keep this tab open.";

function updateFloatingControls() {
  const canFloat = tabEntry || (!isMeeting() && ["screen", "window"].includes(captureMode()));
  const capturing = R.phase === "recording" || R.phase === "paused";
  $("float-tab-controls").hidden = !canFloat || !capturing || Boolean(R.bubble) || !pipSupported();
}

function setPhase(p) {
  if (p !== "idle") preview.stop();
  const wasFinishing = R.phase === "finishing";
  if (captionSession && (p === "paused" || (p === "recording" && R.phase === "paused"))) {
    captionCommand(captionSession, p === "paused" ? "pause" : "resume");
  }
  R.phase = p;
  document.title = p === "recording" ? "● Recording · " + idleTitle : p === "paused" ? "Paused · " + idleTitle : idleTitle;
  if (wasFinishing || p === "finishing") renderList();
  if (p !== "idle") reportToolbar(p);
  if (p !== "paused") annotations.close();
  const live = p === "countdown" || p === "recording" || p === "paused" || p === "finishing" || p === "preparing";
  $("setup").hidden = live; $("live").hidden = !live;
  $("live").classList.toggle("paused", p === "paused");
  $("live-state").textContent = { preparing: "Starting…", countdown: "Get ready", recording: "Recording", paused: "Paused", finishing: savingMessage }[p] || "";
  $("pause").textContent = p === "paused" ? "Resume" : "Pause";
  for (const id of ["pause", "restart", "stop"]) $(id).disabled = !(p === "recording" || p === "paused");
  $("cancel").disabled = !(p === "recording" || p === "paused" || p === "countdown");
  $("draw").hidden = !canDraw();
  updateFloatingControls();
  if (tabEntry) {
    const capturing = p === "recording" || p === "paused";
    if (capturing) $("live-state").textContent = p === "paused" ? "Tab paused" : "Recording tab";
    $("live-hint").textContent = capturing
      ? [R.mic?.getAudioTracks().some(t => t.readyState === "live") ? "Microphone on" : "Microphone off",
         R.display?.getAudioTracks().some(t => t.readyState === "live") ? "Tab audio on" : "Tab audio off"].join(" · ")
      : "";
    if (!capturing) document.querySelector(".tab-live-more").open = false;
  }
  if (R.bubble) R.bubble.setState({ phase: p, elapsed: R.session?.elapsed, canDraw: canDraw() });
}

function fmt(s) { return C.transcriptTimestamp(s); }

async function cameraTrackFor(s) {
  if (!(s.mode === "camera" || s.cameraEnabled)) return null;
  const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
  const pick = pickDevice(cams, s.cameraID);
  R.camStream = await openCamera(pick && pick.deviceId && pick.deviceId !== "default" ? pick.deviceId : undefined);
  let track = R.camStream.getVideoTracks()[0];
  if (s.cameraBackground !== "none" && effectsSupported()) {
    try {
      const cs = track.getSettings();
      const size = s.mode === "camera" ? C.outputSize(cs.width || 1280, cs.height || 720, "p720") : { width: 640, height: 360 };
      R.camEffect = await createCameraEffect(track, s.cameraBackground, await backgroundImage(), size);
      track = R.camEffect.track;
    } catch (e) { console.warn("Camera effect unavailable", e); toast("Camera background effect isn't available in this browser.", true); }
  }
  return track;
}

let bgImageCache;
async function backgroundImage() {
  if (bgImageCache !== undefined) return bgImageCache;
  const blob = await store.getFile("settings", "background").catch(() => null);
  bgImageCache = blob ? await createImageBitmap(blob).catch(() => null) : null;
  return bgImageCache;
}

function releaseDevices() {
  R.region = null;
  if (R.camEffect) { R.camEffect.stop(); R.camEffect = null; }
  if (R.camStream) { R.camStream.getTracks().forEach((t) => t.stop()); R.camStream = null; }
  if (R.display) { R.display.getTracks().forEach((t) => t.stop()); R.display = null; }
  if (R.mic) { R.mic.getTracks().forEach((t) => t.stop()); R.mic = null; }
  if (R.bubble) { R.bubble.close(); R.bubble = null; }
}

// The native share sheet takes its size from the standalone recorder window.
async function pickRecordingDisplay(settings, picker) {
  if (!picker.tabOnly || window !== window.top || !matchMedia("(display-mode: standalone) and (pointer: fine)").matches) {
    return pickDisplay(settings, picker);
  }
  const { outerWidth, outerHeight, screenX, screenY } = window;
  const width = Math.min(screen.availWidth, Math.max(outerWidth, 840));
  const height = Math.min(screen.availHeight, Math.max(outerHeight, 640));
  if (width === outerWidth && height === outerHeight) return pickDisplay(settings, picker);

  const left = screen.availLeft || 0, top = screen.availTop || 0;
  try {
    window.moveTo(Math.max(left, Math.min(screenX, left + screen.availWidth - width)),
      Math.max(top, Math.min(screenY, top + screen.availHeight - height)));
    window.resizeTo(width, height);
    return await pickDisplay(settings, picker);
  } finally {
    window.resizeTo(outerWidth, outerHeight);
    window.moveTo(screenX, screenY);
  }
}

// Unlock speaker output during the Start gesture, before the share picker.
// Keep cues separate from the encoder's audio graph.
function countdownSounds(enabled) {
  if (!enabled || !window.AudioContext) return null;
  try {
    const context = new AudioContext();
    context.resume().catch(() => {});
    return {
      close() { context.close().catch(() => {}); },
      play(started = false) {
        try {
          const now = context.currentTime;
          // A short bell attack over a soft bass note. The start cue rises one octave.
          const layer = (frequency, peak, attack, decay) => {
            const tone = context.createOscillator(), volume = context.createGain();
            tone.frequency.value = frequency;
            volume.gain.setValueAtTime(0, now);
            volume.gain.linearRampToValueAtTime(peak, now + attack);
            volume.gain.exponentialRampToValueAtTime(peak * 0.01, now + decay);
            volume.gain.linearRampToValueAtTime(0, now + decay + 0.04);
            tone.connect(volume).connect(context.destination);
            tone.start(now);
            tone.stop(now + decay + 0.04);
            return tone;
          };
          const body = layer(started ? 260 : 130, 0.38, 0.055, started ? 0.64 : 0.84);
          layer(started ? 2094 : 1047, started ? 0.19 : 0.23, 0.012, started ? 0.34 : 0.42);
          if (started) body.onended = () => this.close();
          else {
            layer(261, 0.045, 0.18, 0.81);
            layer(330, 0.021, 0.22, 0.60);
          }
        } catch { if (started) this.close(); }
      },
    };
  } catch { return null; } // Audio output is optional.
}

$("meeting-captions").onchange = () => {
  $("meeting-caption-details").hidden = !$("meeting-captions").checked;
};
let captionSession = null;
function captionCommand(session, action, extra = {}) {
  return new Promise(resolve => {
    const finish = result => {
      clearTimeout(timeout);
      window.removeEventListener("message", receive);
      resolve(result);
    };
    const receive = event => {
      const data = event.data;
      if (event.source === window && event.origin === location.origin && data?.type === "REEL_MEET_CAPTIONS_RESULT" &&
          data.action === action && data.recordingId === session.recordingId) finish(data.ok === true ? data : null);
    };
    const timeout = setTimeout(() => finish(null), 2500);
    window.addEventListener("message", receive);
    window.postMessage({ type: "REEL_MEET_CAPTIONS", recordingId: session.recordingId, action, ...extra }, location.origin);
  });
}

function resetMeetingHints() {
  $("meeting-captions").checked = false;
  $("meeting-caption-details").hidden = true;
  $("meeting-room").value = "";
  $("meeting-terms").value = "";
}

function beginCaptions(roomCode) {
  const session = captionSession = { recordingId: crypto.randomUUID() };
  captionCommand(session, "start", { roomCode, startedAt: Date.now() }).then(result => {
    if (captionSession !== session) return;
    if (result) $("live-hint").textContent = "Listening for captions from the selected Meet tab.";
    else {
      endCaptions("discard");
      $("live-hint").textContent = "Meet captions unavailable. Recording continues with audio transcription.";
    }
  });
}

async function endCaptions(action) {
  const session = captionSession;
  captionSession = null;
  if (!session) return [];
  const result = await captionCommand(session, action);
  return action === "stop" && Array.isArray(result?.turns) ? result.turns : [];
}
window.addEventListener("pagehide", () => endCaptions("discard"));

async function start({ reuse = false, streamId = null } = {}) {
  if (R.phase !== "idle" || (extensionEntry && !streamId && !reuse)) return;
  captureAttempt++;
  copyRequest++;
  resetReceipt();
  if (!reuse) annotations.reset();
  R.drawingOpened = R.drawingBusy = false;
  const meetingMode = isMeeting();
  const tabOnly = tabEntry;
  let meetingDetails = null, roomCode = null, terms = [];
  const captureOwnerUID = user?.uid;
  const captureAccountGeneration = authGeneration;
  const captureShareGeneration = sharePreferenceGeneration;
  if (meetingMode) {
    try {
      meetingDetails = C.parseMeetingDetails($("meeting-attendees").value);
      terms = [...new Set($("meeting-terms").value.split(",").map(x => x.trim()).filter(Boolean))];
      if (terms.length > 50 || terms.some(x => x.length > 80 || /[<>]/.test(x))) throw new Error("Enter up to 50 terms of 80 characters each, without angle brackets.");
      if ($("meeting-captions").checked) {
        if (!captureOwnerUID) throw new Error("Sign in before including Meet captions.");
        roomCode = /^(?:https:\/\/meet\.google\.com\/(?:meet\/)?)?([a-z]{3}-[a-z]{4}-[a-z]{3})\/?(?:[?#].*)?$/.exec($("meeting-room").value.trim().toLowerCase())?.[1];
        if (!roomCode) throw new Error("Enter a Google Meet link or a room code like abc-defg-hij.");
      }
    }
    catch (e) { toast(e.message, true); return; }
  }
  const s = meetingMode ? C.meetingSettings(settings) : { ...settings, mode: captureMode() };
  const windowOnly = !meetingMode && s.mode === "window";
  const tabShare = tabOnly && captureOwnerUID && s.autoUpload ? {
    expectedOwnerUID: captureOwnerUID,
    consentIsCurrent: () => settings.autoUpload && user?.uid === captureOwnerUID &&
      authGeneration === captureAccountGeneration && sharePreferenceGeneration === captureShareGeneration,
  } : null;
  if (toolbarOptions) {
    const { mic, tabAudio } = toolbarOptions;
    s.cameraEnabled = toolbarOptions.camera;
    s.audio = mic ? (tabAudio ? "micAndSystem" : "micOnly") : (tabAudio ? "systemOnly" : "none");
    s.monitorTabAudio = tabAudio;
    if (!toolbarSetup) s.countdownSeconds = 0;
  }
  const meetingTitle = $("meeting-title").value.trim();
  setPhase("preparing");
  const sounds = toolbarSetup ? toolbarSetup.sounds : countdownSounds(!meetingMode && s.countdownSeconds > 0);
  if (toolbarSetup) {
    R.bubble = await toolbarSetup.bubble;
    R.bubble?.win.document.body.classList.add("always");
    toolbarSetup = null;
  }
  const bail = (msg) => {
    sounds?.close();
    if (msg) toast(msg, true);
    releaseDevices();
    if (R.unlock) { R.unlock(); R.unlock = null; }
    R.session = null;
    reportToolbar("error", msg || "Recording cancelled.");
    setPhase("idle");
  };
  const persist = () => navigator.storage?.persist?.().catch(() => {});
  if (!tabOnly && !windowOnly) {
    if ("Notification" in window && Notification.permission === "default") Notification.requestPermission().catch(() => {});
    persist();
  }
  let camTrack = null;
  const prepareCameraAndBubble = async () => {
    camTrack = await cameraTrackFor(s);
    // PiP may need a fresh gesture once the browser's sharing picker closes.
    const cropDisplay = s.mode === "area" && R.display?.getVideoTracks()[0]?.getSettings().displaySurface === "monitor";
    if (!pipSupported() || s.mode === "camera" || cropDisplay ||
        (tabOnly && !navigator.userActivation?.isActive)) return;
    try {
      R.bubble = await openRecordingBubble(camTrack, C.BUBBLE_DIAMETER[s.bubbleSize]);
    } catch (e) { console.warn("Bubble window unavailable", e); R.bubble = null; }
  };
  try {
    if (!reuse) {
      if (s.mode !== "camera") {
        try {
          if (streamId) {
            // Chrome issued this one-use capability for one tab and this consumer document.
            const mandatory = { chromeMediaSource: "tab", chromeMediaSourceId: streamId };
            R.display = await navigator.mediaDevices.getUserMedia({
              video: { mandatory: { ...mandatory, maxFrameRate: s.fps } },
              audio: toolbarOptions.tabAudio ? { mandatory } : false,
            });
          } else {
            R.display = await pickRecordingDisplay(s, { tabOnly, windowOnly });
          }
        }
        catch (e) { return bail(e && e.name === "NotAllowedError" ? null : "Couldn't start screen capture: " + e.message); }
      }
      // Check the returned stream before opening devices or starting the countdown.
      if (!meetingMode && !tabOnly && C.usesSystem(s.audio) &&
          R.display?.getVideoTracks()[0]?.getSettings().displaySurface === "window" &&
          !R.display.getAudioTracks().some(track => track.readyState === "live")) {
        const consequence = C.usesMic(s.audio) ? "Only your microphone can be recorded." : "The recording will be silent.";
        if (!window.confirm("Window sound wasn’t shared. " + consequence +
            "\n\nChoose Cancel to try again with audio sharing on, or OK to continue without window sound.")) {
          return bail("Choose the window again and turn on audio sharing if available.");
        }
      }
      // Open the native share picker before requesting camera permission or creating
      // the PiP bubble. Those windows can steal focus and prevent the picker appearing.
      if (!tabOnly && !windowOnly && s.mode !== "area") await prepareCameraAndBubble();
      if (s.mode === "area") {
        R.region = await chooseRecordingRegion($("region-dialog"), R.display.getVideoTracks()[0]);
        if (!R.region) return bail();
        await prepareCameraAndBubble();
      }
      if (windowOnly) {
        if (R.display?.getVideoTracks()[0]?.getSettings().displaySurface !== "window") {
          return bail("Choose a window in the share picker to record it.");
        }
        // Opening a PiP window here can take Windows focus back from the chosen window.
        // Camera compositing works without PiP; floating controls remain available by request.
        camTrack = await cameraTrackFor(s);
        persist();
      }
      if (tabOnly) {
        if (!streamId && R.display?.getVideoTracks()[0]?.getSettings().displaySurface !== "browser") {
          return bail("Choose a browser tab in the share picker to record it.");
        }
        persist();
        if (!toolbarOptions) await prepareCameraAndBubble();
        else if (s.cameraEnabled) {
          camTrack = await cameraTrackFor(s);
          if (camTrack) R.bubble?.setStream(new MediaStream([camTrack]));
        }
        if (toolbarStopRequested) return bail("Recording cancelled.");
      }
      if (meetingMode && !R.display?.getAudioTracks().length) return bail("Computer sound was not shared. Choose the meeting tab with tab audio, or your screen with system audio, then try again.");
      if (toolbarOptions?.mic) {
        try {
          const permission = await navigator.permissions.query({ name: "microphone" });
          if (permission.state === "prompt") document.documentElement.dataset.reelExtensionMicPermission = "prompt";
          R.mic = await openMic(s.microphoneID || undefined, s.microphoneNoiseSuppression);
        } catch {
          return bail("Microphone unavailable. Allow microphone access or turn it off in the extension and try again.");
        } finally {
          delete document.documentElement.dataset.reelExtensionMicPermission;
        }
      } else if (C.usesMic(s.audio)) {
        const mics = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
        const pick = pickDevice(mics, s.microphoneID);
        try { R.mic = await openMic(pick && pick.deviceId !== "default" ? pick.deviceId : undefined, s.microphoneNoiseSuppression); }
        catch (e) { if (meetingMode) return bail("Microphone permission is needed to capture your side of the meeting."); toast("Microphone unavailable: recording without it.", true); R.mic = null; }
      }
    } else {
      camTrack = R.camEffect ? R.camEffect.track : (R.camStream ? R.camStream.getVideoTracks()[0] : null);
    }
  } catch (e) {
    return bail(e && e.name === "NotAllowedError" ? "Camera permission was denied." : e.message);
  }
  if (toolbarOptions && (toolbarStopRequested || R.display?.getVideoTracks()[0]?.readyState !== "live")) {
    return bail("Tab capture ended before recording started.");
  }
  if (s.mode === "camera" && !camTrack) return bail("No camera found.");

  const screen = R.display?.getVideoTracks()[0];
  if (s.mode !== "camera" && screen?.readyState !== "live") return bail("Sharing stopped before recording started. Choose your source again.");
  if (camTrack && camTrack.readyState !== "live") return bail("Camera stopped before recording started. Check your camera and try again.");
  const surface = screen?.getSettings().displaySurface;
  // Whole-screen capture shows the bubble window itself; otherwise draw the camera into the video.
  const composite = !!camTrack && (!!R.region || surface !== "monitor" || !R.bubble);

  const now = new Date();
  let r;
  try {
    const recordingNonce = C.newRecordingNonce();
    const shareID = captureOwnerUID ? await C.ownerShareID(captureOwnerUID, recordingNonce) : C.newShareID();
    r = C.newRecording({ shareID, createdAt: now, mode: s.mode === "camera" || R.region ? s.mode : modeForSurface(surface),
      upload: !tabOnly && s.autoUpload && captureOwnerUID ? "pending" : "localOnly" });
    r.recordingNonce = recordingNonce;
    if (tabOnly) r.tabCapture = true;
    if (captureOwnerUID) r.recordingOwnerUID = captureOwnerUID;
  } catch (e) {
    return bail(e.message);
  }
  if (meetingDetails) {
    r.meeting = meetingDetails;
    if (captureOwnerUID) r.meeting.ownerUID = captureOwnerUID;
    r.meeting.calendar = deliveryCalendarEvents.get($("meeting-calendar-invite").value)?.calendar ?? null;
    r.meeting.deliveryStatus = "pending";
    r.title = meetingTitle || "Meeting " + now.toLocaleString();
    r.titleIsCustom = true;
  }
  r.transcriptStatus = s.audio === "none" ? "none" : "pending";
  r.captureState = "recording";

  R.recording = r; R.tabShare = tabShare; R.log = C.newSegmentLog(); R.writes = Promise.resolve(); R.uploader = null; R.cancelCountdown = false; R.countdownError = null;
  // Lock before exposing the unfinished row to recovery in another tab.
  if (navigator.locks) {
    await new Promise((locked) => navigator.locks.request("reel-recording-" + r.id, () => { locked(); return new Promise((res) => { R.unlock = res; }); }));
  }

  try { await library.update(r, { log: R.log, progress: null, codecs: null, ...(meetingMode ? { terms } : {}) }); }
  catch (e) { return bail("Couldn't start recording: " + e.message); }

  const sessionObj = new CaptureSession({
    settings: s, display: R.display, trackAudioHoldback: true, camera: camTrack, mic: R.mic, composite, region: R.region,
    events: {
      onInit: (bytes, codecs) => queueWrite(async () => {
        await store.putFile(r.id, C.File.initSegment, bytes);
        R.log.hasInit = true;
        await store.updateRow(r.id, { log: R.log, codecs });
        R.uploader && R.uploader.segmentWritten(null, R.log);
      }),
      onSegment: (index, duration, bytes) => queueWrite(async () => {
        await store.putFile(r.id, C.segmentFile(index), bytes);
        const entry = { index, duration, bytes: bytes.byteLength };
        C.SegmentLog.append(R.log, entry);
        await store.updateRow(r.id, { log: R.log });
        R.uploader && R.uploader.segmentWritten(entry, R.log);
      }),
      onThumb: (blob) => queueWrite(async () => {
        await store.putFile(r.id, C.File.thumbnail, blob);
        const cur = library.get(r.id); cur.hasThumbnail = true; await library.update(cur);
      }),
      onTick: (m) => {
        $("live-time").textContent = fmt(m.elapsed);
        if (R.bubble) R.bubble.setState({ phase: R.phase, elapsed: m.elapsed, canDraw: canDraw() });
        if (R.uploader) $("live-upload").textContent = `${R.uploader.progress.uploaded.length}/${m.segments} parts uploaded`;
      },
      onSourceEnded: () => {
        if (R.phase === "countdown") { R.cancelCountdown = true; R.countdownError = "Sharing stopped before recording started."; }
        if (R.phase === "recording" || R.phase === "paused") stop();
      },
      onError: (e) => {
        if (R.phase === "countdown") { R.cancelCountdown = true; R.countdownError = e.message; return; }
        toast("Recording stopped: " + e.message, true); stop();
      },
    },
  });
  R.session = sessionObj;

  // Attach rejection handling immediately while the countdown and live-upload setup run.
  const prepare = sessionObj.prepare().catch(error => {
    R.cancelCountdown = true;
    R.countdownError = error.message;
  });
  const live = tabOnly && !tabShare ? null : publisher.beginLive(r, tabShare || undefined).catch(error => {
    console.warn("Live upload unavailable:", error.message);
    return null;
  });
  setPhase("countdown");
  for (let n = s.countdownSeconds; n >= 1 && !R.cancelCountdown; n--) {
    $("countdown-big").hidden = false; $("countdown-big").textContent = String(n);
    sounds?.play();
    if (R.bubble) R.bubble.countdown(n);
    await sleep(1000);
  }
  $("countdown-big").hidden = true;
  if (R.bubble) R.bubble.countdown(0);
  R.uploader = await live;
  R.liveUpload = !!R.uploader;
  await prepare;
  try { sessionObj.assertVideoSourcesLive(); }
  catch (e) { R.cancelCountdown = true; R.countdownError ||= e.message; }
  if (R.region && screen.readyState !== "live") {
    R.cancelCountdown = true; R.countdownError = "Sharing stopped before recording started.";
  }
  if (toolbarOptions && (toolbarStopRequested || screen?.readyState !== "live")) {
    R.cancelCountdown = true;
    R.countdownError = "Tab capture ended before recording started.";
  }
  const cur = library.get(r.id);
  if (!R.cancelCountdown) {
    cur.width = sessionObj.size.width; cur.height = sessionObj.size.height; cur.captureState = "recording";
    if (!sessionObj.info.audio) cur.transcriptStatus = "none";
    await library.update(cur);
    try { sessionObj.assertVideoSourcesLive(); }
    catch (e) { R.cancelCountdown = true; R.countdownError ||= e.message; }
  }
  if (R.cancelCountdown) {
    await sessionObj.cancel();
    await R.uploader?.halt();
    await discard(r);
    return bail(R.countdownError ? "Couldn't start recording: " + R.countdownError : null);
  }
  if (annotations.strokes.length) sessionObj.setAnnotations(annotations.strokes);
  sessionObj.begin();
  if (meetingMode) resetMeetingHints();
  if (roomCode && captureAccountGeneration === authGeneration) beginCaptions(roomCode);
  sounds?.play(true);
  setPhase("recording");
  if (!meetingMode && screen && s.showCursor === false && screen.getSettings().cursor !== "never") {
    toast("This browser could not confirm that the pointer was hidden for the selected source.");
  }
  if (!tabEntry) $("live-hint").textContent = R.bubble ? "Use the floating bubble to pause or stop while you work in other apps." : "";
  console.info("Recording started", sessionObj.info, `${cur.width}x${cur.height}`, "live", R.liveUpload);
}

function queueWrite(fn) { R.writes = R.writes.then(fn).catch((e) => console.error("Saving segment failed", e)); return R.writes; }

async function openDrawing() {
  if (!canDraw() || R.drawingBusy || annotations.isOpen) return;
  const capture = R.session, generation = authGeneration;
  const track = R.display.getVideoTracks()[0];
  if (track?.readyState !== "live") return;
  R.drawingBusy = true;
  if (R.phase === "recording") { capture.pause(); setPhase("paused"); }
  const isCurrent = () => R.session === capture && R.phase === "paused" && authGeneration === generation;
  try {
    const deadline = performance.now() + 2000;
    while (isCurrent() && !capture.pauseConfirmed && performance.now() < deadline) await sleep(25);
    if (!isCurrent()) return;
    if (!capture.pauseConfirmed) throw new Error("Pause not confirmed");
    const opened = await annotations.open(track, R.region, capture.size, () => isCurrent() && capture.pauseConfirmed);
    if (opened && R.session === capture) R.drawingOpened = true;
  } catch {
    if (isCurrent()) toast("Couldn't open the drawing preview. Recording is paused. Select Resume to continue.", true);
  } finally {
    if (R.session === capture) R.drawingBusy = false;
  }
}

async function pauseResume() {
  if (!R.session) return;
  if (R.phase === "recording") { R.session.pause(); setPhase("paused"); }
  else if (R.phase === "paused" && !R.drawingBusy && !annotations.isOpen) {
    const capture = R.session, afterDrawing = R.drawingOpened;
    // Give Chromium time to remove the dialog from the shared surface, then drop the last captured frame.
    if (afterDrawing) {
      R.drawingBusy = true;
      await sleep(150);
      if (R.session !== capture || R.phase !== "paused") return;
      R.drawingBusy = false;
    }
    R.drawingOpened = false;
    capture.resume({ dropScreenFrame: afterDrawing });
    setPhase("recording");
  }
}

async function openRecordingBubble(camera, size) {
  let bubble;
  bubble = await openBubble({
    stream: camera instanceof MediaStream ? camera : camera ? new MediaStream([camera]) : null, size, compactControls: tabEntry && !camera,
    handlers: {
      onPause: () => pauseResume(), onStop: (nav) => stop(nav), onCancel: () => cancel(),
      onRestart: () => { if (R.bubble === bubble) void restart(); },
      onDraw: () => { window.focus(); void openDrawing(); },
      onKey: (e, nav) => onShortcut(e, nav), onClose: () => { if (R.bubble === bubble) onBubbleClosed(); },
    },
  });
  // A bubble can open after recording has already started (for example, after
  // Chrome drops activation on the first tab capture attempt). Seed it from the
  // live recorder state instead of showing the initial “Starting…” placeholder.
  bubble?.setState({ phase: R.phase, elapsed: R.session?.elapsed, canDraw: canDraw() });
  return bubble;
}

function onBubbleClosed() {
  R.bubble = null;
  updateFloatingControls();
  // The bubble is no longer on screen: draw the camera into the video from now on.
  if (R.session && (R.phase === "recording" || R.phase === "paused" || R.phase === "countdown") && (R.camStream || R.camEffect)) R.session.setComposite(true);
}

/** Reserve clipboard access in the Stop gesture, then supply the playable URL. */
async function stop(nav) {
  if (!R.session || !(R.phase === "recording" || R.phase === "paused")) return;
  const r = library.get(R.recording.id);
  const uploader = R.uploader;
  const owner = user?.uid, generation = authGeneration;
  const tabShare = R.tabShare;
  const stoppedAttempt = captureAttempt, copyGeneration = copyPreferenceGeneration;
  const shareOnStop = r.tabCapture ? Boolean(tabShare?.consentIsCurrent()) :
    Boolean(owner && r.recordingOwnerUID === owner && settings.autoUpload && C.automaticCloudAllowed(r));
  const copy = shareOnStop && settings.copyLinkOnStop ? pendingLinkCopy(nav) : null;
  if (!C.isMeeting(r)) beginReceipt(r);
  R.stoppedAt = Date.now();
  const captions = endCaptions("stop");
  setPhase("finishing");
  if (r.tabCapture) showTabLibrary(true);
  const sessionObj = R.session;
  let savedLocally = false;
  let floatingResult = "", linkPresentation = null;
  const shareIsCurrent = () => user?.uid === owner && generation === authGeneration &&
    (!r.tabCapture || tabShare?.consentIsCurrent());
  const presentLink = shared => {
    if (!shared || !shareIsCurrent() || linkPresentation || stoppedAttempt !== captureAttempt) return;
    const url = C.shareURL(shared, CLOUD_CONFIG);
    if (!copy || (r.tabCapture && (!settings.copyLinkOnStop || copyGeneration !== copyPreferenceGeneration))) {
      copy?.cancel();
      showLastLink(url);
      floatingResult = "Link ready in the recorder";
      if (r.tabCapture) shareBubble?.showShareResult(floatingResult);
      linkPresentation = Promise.resolve();
      return;
    }
    linkPresentation = copy.ready(url).then(copied => {
      if (!shareIsCurrent()) return;
      floatingResult = copied ? "Link copied" : "Link ready in the recorder";
      if (r.tabCapture) shareBubble?.showShareResult(floatingResult);
    });
  };
  // Keep the floating controls available for clipboard fallback and the result.
  const shareBubble = copy && nav && R.bubble?.win.navigator === nav ? R.bubble : null;
  if (shareBubble) { shareBubble.waitForLink(); R.bubble = null; }
  else if (R.bubble) { R.bubble.close(); R.bubble = null; }
  try {
    await sessionObj.stop();
    releaseDevices();
    await R.writes;
    const log = R.log;
    log.ended = true;
    let cur = library.get(r.id);
    cur.captureState = "finalizing"; cur.durationSeconds = Math.round(C.SegmentLog.totalDuration(log) * 1000) / 1000;
    await library.update(cur, { log });
    const liveReady = uploader && (!r.tabCapture || shareOnStop) &&
      publisher.finishLive(r.id, uploader, log, R.stoppedAt, tabShare || undefined);
    if (r.tabCapture && liveReady) liveReady.then(ready => { if (ready) presentLink(library.get(r.id)); });
    const halted = r.tabCapture && !shareOnStop ? uploader?.halt() : null;
    await publisher.finalizeLocal(r.id, log);
    savedLocally = true;
    R.session = null; R.uploader = null;
    if (R.unlock) { R.unlock(); R.unlock = null; }
    setPhase("idle");
    reportToolbar("saved");
    cur = library.get(r.id);
    if (!visibleToCurrentAccount(cur)) {
      copy?.cancel();
      if (r.tabCapture && uploader) {
        await halted;
        await publisher.removeStagedTabShare(cur);
      }
      return;
    }
    if (C.isMeeting(cur)) {
      toast("Meeting video saved locally. Sending audio securely for transcription…");
      syncMeetingMetadata(cur);
      processRecording(cur, { captions });
    } else {
      const sharing = shareOnStop && shareIsCurrent();
      const cloudTranscript = sharing && settings.uploadMP4 && C.canTranscribeSharedRecording(CLOUD_CONFIG, cur);
      if (cur.transcriptStatus === "pending" && !cloudTranscript) processRecording(cur);
      if (receiptRecording === r && !$("last-link").textContent) {
        $("last-status").textContent = shareOnStop && shareIsCurrent() ? "Saved. Preparing share link…" : "Saved in this browser";
      }
      if (sharing) {
        if (!linkPresentation) toast("Recording saved. Preparing share link…");
        const publish = publisher.publish(cur, { expectedOwnerUID: owner, ...tabShare,
          onPlayable: r.tabCapture ? presentLink : null }).catch(error => {
          console.error("Publishing saved recording failed", error);
          if (shareIsCurrent()) toast("Recording saved locally. Upload failed. Retry from your recordings.", true);
          return false;
        });
        if (cloudTranscript) publish.then(published => {
          const saved = library.get(cur.id);
          if (!published && saved?.transcriptStatus === "pending" && visibleToCurrentAccount(saved)) processRecording(saved);
        });
        if (r.tabCapture) {
          await publish;
          if (!shareIsCurrent() && !linkPresentation) await publisher.removeStagedTabShare(cur);
        } else {
          const ready = (liveReady && await liveReady) || await publish;
          if (ready) presentLink(library.get(r.id));
        }
        if (linkPresentation) await linkPresentation;
        else {
          copy?.cancel();
          if (receiptRecording === r) $("last-status").textContent = "Saved in this browser. Share link unavailable.";
        }
      } else {
        copy?.cancel();
        toast(user ? "Recording saved in this browser" : "Recording saved in this browser. Sign in to share it.");
        if (r.tabCapture && uploader) {
          await halted;
          await publisher.removeStagedTabShare(cur);
        }
      }
    }
  } catch (e) {
    copy?.cancel();
    console.error(e);
    if (receiptRecording === r && !$("last-link").textContent) $("last-status").textContent = savedLocally
      ? "Saved in this browser. Share link unavailable." : "Couldn’t save the recording";
    if (savedLocally) {
      if (user?.uid === owner && generation === authGeneration) toast("Recording saved locally. Use Upload or Copy link in your recordings.", true);
      return;
    }
    await R.writes;
    if (r.tabCapture) await uploader?.halt();
    R.session = null;
    if (R.unlock) { R.unlock(); R.unlock = null; }
    releaseDevices();
    setPhase("idle");
    if (tabEntry) showTabLibrary(true);
    reportToolbar("error", "Couldn't save recording: " + e.message);
    toast("Couldn't save recording: " + e.message + " Check your recording for recoverable video.", true);
  } finally {
    if (shareBubble && floatingResult) {
      if (!r.tabCapture) shareBubble.showShareResult(floatingResult);
    } else shareBubble?.close();
  }
}

async function discard(r) {
  const cur = library.get(r.id) || r;
  if (C.mayHaveRemote(cur.upload)) await publisher.delete(cur);
  else await library.remove(cur.id);
}

async function cancel({ confirmFirst = true, keepDevices = false } = {}) {
  if (R.phase === "countdown") { R.cancelCountdown = true; return; }
  if (!R.session || !(R.phase === "recording" || R.phase === "paused")) return;
  if (confirmFirst && R.session.elapsed > 3 && !window.confirm(`Discard this recording? The ${fmt(R.session.elapsed)} you've recorded will be deleted.`)) return;
  setPhase("finishing");
  endCaptions("discard");
  const sessionObj = R.session, r = R.recording;
  if (!keepDevices && R.bubble) { R.bubble.close(); R.bubble = null; }
  if (keepDevices) { sessionObj.display = null; sessionObj.mic = null; }   // keep streams for the restart
  await sessionObj.cancel();
  await R.writes;
  await R.uploader?.halt();
  R.session = null; R.uploader = null;
  try { await discard(r); }
  finally {
    if (R.unlock) { R.unlock(); R.unlock = null; }
    if (!keepDevices) releaseDevices();
    setPhase("idle");
  }
  if (!keepDevices) reportToolbar("error", "Recording discarded.");
  toast("Recording discarded");
}

/** Restart: discard and record again with the same screen, camera and mic (no new picker). */
async function restart() {
  if (!R.session || !["recording", "paused"].includes(R.phase)) return;
  await cancel({ confirmFirst: false, keepDevices: true });
  await start({ reuse: true });
}

// ---------------------------------------------------------------- shortcuts (page and bubble focus only)

function onShortcut(e, nav) {
  if (!(e.ctrlKey && e.altKey) || e.metaKey) return;
  if (e.code === "KeyR") { e.preventDefault(); if (R.phase === "idle") start(); else if (R.phase === "recording" || R.phase === "paused") stop(nav); else if (R.phase === "countdown") cancel(); }
  else if (e.code === "KeyP") { e.preventDefault(); pauseResume(); }
  else if (e.code === "Backspace") { e.preventDefault(); cancel(); }
}
document.addEventListener("keydown", (e) => onShortcut(e));

// The browser extension can operate an existing capture. Pressing Start still
// supplies the browser's own user activation for choosing what to share.
document.addEventListener("reel-recorder-shortcut", (event) => {
  if (event.detail === "active") {
    if (R.phase !== "idle") event.preventDefault();
    return;
  }
  const field = document.activeElement;
  if (document.hasFocus() && (field?.matches("input, textarea, select") || field?.isContentEditable)) return;
  const capturing = R.phase === "recording" || R.phase === "paused";
  switch (event.detail) {
    case "open":
      if (R.phase === "idle") $("start").focus();
      break;
    case "pause":
      if (capturing) pauseResume();
      break;
    case "stop":
      if (capturing) void stop();
      break;
    case "cancel":
      if (capturing || R.phase === "countdown") void cancel();
      break;
  }
});

// ---------------------------------------------------------------- setup form

const CAMERA_OFF = "__off__";

async function fillDevices() {
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch {}
  const fill = (sel, kind, saved) => {
    const list = devices.filter((d) => d.kind === kind);
    sel.textContent = "";
    if (!list.length || !list[0].label) {
      const o = document.createElement("option"); o.value = ""; o.textContent = list.length ? "Default (allow access to choose)" : "None found"; sel.appendChild(o);
      return;
    }
    for (const d of list) { const o = document.createElement("option"); o.value = d.deviceId; o.textContent = d.label || d.deviceId; sel.appendChild(o); }
    const pick = pickDevice(list, saved);
    if (pick) sel.value = pick.deviceId;
  };
  const camera = $("camera");
  camera.replaceChildren(new Option("Camera off", CAMERA_OFF), new Option("Default camera", ""));
  for (const device of devices.filter(d => d.kind === "videoinput" && d.label && d.deviceId && d.deviceId !== "default")) {
    camera.add(new Option(device.label, device.deviceId));
  }
  refreshForm();
  fill($("mic"), "audioinput", settings.microphoneID);
}

function bindSettings() {
  const sel = { mode: "mode", background: "cameraBackground", bubble: "bubbleSize", audio: "audio", quality: "quality" };
  for (const [id, key] of Object.entries(sel)) {
    $(id).value = settings[key];
    $(id).addEventListener("change", () => {
      settings[key] = $(id).value;
      if (key === "audio") useWindowAudioDefault = false;
      if (key === "mode") {
        applyAudioDefault();
        $("audio").value = settings.audio;
      }
      saveSettings(key);
      refreshForm();
    });
  }
  $("fps").value = String(settings.fps);
  $("fps").addEventListener("change", () => { settings.fps = parseInt($("fps").value, 10); saveSettings("fps"); });
  $("countdown").value = String([0, 1, 3, 5].includes(settings.countdownSeconds) ? settings.countdownSeconds : 3);
  $("countdown").addEventListener("change", () => { settings.countdownSeconds = parseInt($("countdown").value, 10); saveSettings("countdownSeconds"); });
  const language = $("transcription-language");
  language.replaceChildren(...whisperLanguageOptions().map(({ code, label }) => new Option(label, code)));
  language.value = settings.transcriptionLanguage;
  language.addEventListener("change", () => { settings.transcriptionLanguage = language.value; saveSettings("transcriptionLanguage"); });
  const checks = { "camera-on": "cameraEnabled", "auto-upload": "autoUpload", "copy-on-stop": "copyLinkOnStop", "upload-mp4": "uploadMP4", "show-cursor": "showCursor" };
  for (const [id, key] of Object.entries(checks)) {
    $(id).checked = settings[key];
    $(id).addEventListener("change", () => { settings[key] = $(id).checked; saveSettings(key); refreshForm(); });
  }
  $("microphone-noise-suppression").checked = settings.microphoneNoiseSuppression;
  $("microphone-noise-suppression").addEventListener("change", () => {
    settings.microphoneNoiseSuppression = $("microphone-noise-suppression").checked;
    saveSettings("microphoneNoiseSuppression");
  });
  $("camera").addEventListener("change", () => {
    const value = $("camera").value;
    if (captureMode() !== "camera") settings.cameraEnabled = value !== CAMERA_OFF;
    if (value !== CAMERA_OFF) settings.cameraID = value || null;
    saveSettings("cameraEnabled", "cameraID");
    refreshForm();
  });
  $("mic").addEventListener("change", () => { settings.microphoneID = $("mic").value || null; saveSettings("microphoneID"); });
  $("bg-image").addEventListener("change", async () => {
    const f = $("bg-image").files[0];
    if (!f) return;
    await store.putFile("settings", "background", f);
    bgImageCache = undefined;
    toast("Background image saved");
  });
  if (tabEntry) {
    for (const input of [$("tab-microphone"), $("tab-sound")]) {
      input.addEventListener("change", () => {
        settings.audio = tabAudioMode($("tab-microphone").checked, $("tab-sound").checked);
        const stored = readSettings();
        const previous = stored.audio || "systemOnly";
        stored.audio = input.id === "tab-microphone"
          ? tabAudioMode(input.checked, C.usesSystem(previous))
          : tabAudioMode(C.usesMic(previous), input.checked);
        writeSettings(stored);
        refreshForm();
      });
    }
  }
  $("float-tab-controls").addEventListener("click", async () => {
    if (R.bubble || !["recording", "paused"].includes(R.phase)) return;
    const session = R.session;
    const camera = R.camEffect?.track || R.camStream?.getVideoTracks()[0];
    try {
      const bubble = await openRecordingBubble(camera, C.BUBBLE_DIAMETER[settings.bubbleSize]);
      if (R.session !== session || !["recording", "paused"].includes(R.phase)) { bubble?.close(); return; }
      R.bubble = bubble;
      setPhase(R.phase);
    } catch { toast("Floating controls couldn’t open. You can still pause or stop here.", true); }
  });
  $("start").addEventListener("click", () => start());
  $("pause").addEventListener("click", () => pauseResume());
  $("draw").addEventListener("click", () => openDrawing());
  $("stop").addEventListener("click", () => stop());
  $("cancel").addEventListener("click", () => cancel());
  $("restart").addEventListener("click", () => restart());
  navigator.mediaDevices && navigator.mediaDevices.addEventListener && navigator.mediaDevices.addEventListener("devicechange", fillDevices);
  refreshForm();
}
function refreshForm() {
  const mode = captureMode();
  const meeting = isMeeting();
  const windowOnly = !meeting && mode === "window";
  $("recording-intro").hidden = tabEntry || windowOnly;
  $("window-picker-help").hidden = !windowOnly && !(screenEntry && !meeting && mode === "screen");
  $("window-picker-help").textContent = (windowOnly
    ? "Press Record, then choose the window to share."
    : "To switch tabs while recording, share the browser window or your entire screen.") +
    (C.usesSystem(settings.audio) ? " Keep audio sharing on in the picker to include computer sound." : "");
  $("start").textContent = meeting ? "Start meeting recording" : extensionEntry ? "Start recording the selected tab" : tabEntry ? "Choose a tab to record" : windowOnly ? "Record" : "Start recording";
  const audioSource = tabEntry ? "tab audio" : windowOnly ? "window audio" : "system audio";
  $("audio").options.namedItem("mic-tab-audio").textContent = `Microphone + ${audioSource}`;
  $("audio").options.namedItem("tab-audio").textContent = `${audioSource[0].toUpperCase()}${audioSource.slice(1)} only`;
  const camOn = mode === "camera" || settings.cameraEnabled;
  if (tabEntry) {
    $("tab-microphone").checked = C.usesMic(settings.audio);
    $("tab-sound").checked = C.usesSystem(settings.audio);
    $("audio").value = settings.audio;
  }
  const camera = $("camera");
  const off = camera.querySelector('option[value="__off__"]');
  if (off) { off.hidden = mode === "camera"; off.disabled = mode === "camera"; }
  const savedCamera = settings.cameraID && Array.from(camera.options).some(option => option.value === settings.cameraID);
  camera.value = !camOn ? CAMERA_OFF : savedCamera ? settings.cameraID : "";
  $("camera-on").checked = camOn;
  $("camera-on").disabled = mode === "camera";
  $("background").disabled = !camOn || !effectsSupported(); $("bubble").disabled = mode === "camera" || !settings.cameraEnabled;
  $("bg-image-row").hidden = settings.cameraBackground !== "image";
  $("mic").disabled = !C.usesMic(settings.audio);
  $("copy-on-stop").disabled = $("upload-mp4").disabled = !settings.autoUpload;
  $("shared-transcript-disclosure").hidden = CLOUD_CONFIG.sharedRecorderTranscription !== true || meeting ||
    !settings.autoUpload || settings.audio === "none";
  if (camOn && settings.cameraBackground !== "none" && effectsSupported()) preloadEffects();
}

// ---------------------------------------------------------------- library list

const thumbURLs = new Map();
async function thumbURL(r) {
  if (!r.hasThumbnail) return null;
  if (thumbURLs.has(r.id)) return thumbURLs.get(r.id);
  const b = await store.getFile(r.id, C.File.thumbnail).catch(() => null);
  if (!visibleToCurrentAccount(r)) return null;
  if (thumbURLs.has(r.id)) return thumbURLs.get(r.id);
  const u = b ? URL.createObjectURL(b) : null;
  thumbURLs.set(r.id, u);
  return u;
}
function statusText(r) {
  if (R.phase === "finishing" && R.recording?.id === r.id) return savingMessage;
  if (r.captureState === "recording" && R.recording && R.recording.id === r.id && R.phase !== "idle") return "Recording…";
  if (r.captureState === "recording" || r.captureState === "finalizing") {
    const recovery = publisher.recoveryStatus.get(r.id);
    if (recovery === "active") return "Recording may still be open in another tab";
    if (recovery === "unavailable") return "No recoverable video was saved";
    if (recovery === "failed") return "Recovery failed";
    return "Interrupted";
  }
  if (r.upload === "uploaded") return "Shared" + (r.access.key ? " · password" : "") + (r.access.expiresAt ? " · expires " + r.access.expiresAt.toLocaleString() : "");
  if (r.tabCapture && (r.playback.hls || r.playback.mp4)) return "Share link ready";
  if (r.upload === "localOnly") return "In this browser only";
  return C.uploadStateLabel(r.upload);
}

let renderPending = false, renderedList = 0, renderSequence = 0;
function renderList() {
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(async () => {
    renderPending = false;
    const generation = authGeneration, sequence = ++renderSequence;
    const list = $("list"), items = library.list().filter(visibleToCurrentAccount);
    const rows = await Promise.all(items.map(renderItem));
    if (generation !== authGeneration || sequence < renderedList) return;
    renderedList = sequence;
    $("empty").hidden = items.length > 0;
    list.replaceChildren(...rows);
  });
}
async function renderItem(r) {
  const li = document.createElement("li"); li.className = "rec-item"; li.dataset.id = r.id;
  const u = await thumbURL(r);
  if (u) { const img = document.createElement("img"); img.src = u; img.alt = ""; li.appendChild(img); }
  else { const d = document.createElement("div"); d.className = "noimg"; li.appendChild(d); }
  const body = document.createElement("div");
  const title = document.createElement("button"); title.className = "rec-title"; title.textContent = r.title; title.title = "Rename";
  title.addEventListener("click", async () => {
    if (!visibleToCurrentAccount(r)) return;
    const t = window.prompt("Rename recording", r.title);
    if (t != null) await publisher.rename(r, t);
  });
  const meta = document.createElement("div"); meta.className = "rec-meta";
  const busy = r.captureState === "recording" || r.captureState === "finalizing";
  const activeHere = R.recording?.id === r.id && R.phase !== "idle";
  const recovery = publisher.recoveryStatus.get(r.id);
  const bits = [r.createdAt.toLocaleString()];
  if (!busy || r.durationSeconds > 0) bits.push(fmt(r.durationSeconds));
  bits.push(statusText(r));
  if (r.viewCount != null) bits.push(r.viewCount + (r.viewCount === 1 ? " view" : " views"));
  if (r.trim) bits.push(`trimmed ${fmt(r.trim.start)}–${fmt(r.trim.end)}`);
  meta.textContent = bits.join(" · ");
  if (typeof r.upload === "object") meta.classList.add("status-failed");
  body.append(title, meta);
  const p = library.progress.get(r.id);
  if (p != null) { const bar = document.createElement("div"); bar.className = "progress"; const f = document.createElement("div"); f.style.width = Math.round(p * 100) + "%"; bar.appendChild(f); body.appendChild(bar); }
  const actions = document.createElement("div"); actions.className = "rec-actions";
  const btn = (label, fn, cls) => { const b = document.createElement("button"); b.type = "button"; b.textContent = label; if (cls) b.className = cls; b.addEventListener("click", () => { if (visibleToCurrentAccount(r)) fn(); }); actions.appendChild(b); return b; };
  const remote = r.upload === "uploaded" || (r.tabCapture && (r.playback.hls || r.playback.mp4));
  if (busy && !activeHere && recovery !== "unavailable") {
    btn("Check for recoverable video", async () => {
      const currentGeneration = authGeneration;
      const result = await publisher.recover({
        include: row => row.id === r.id && visibleToCurrentAccount(row),
        isCurrent: () => currentGeneration === authGeneration,
        autoPublish: false,
      });
      if (result.recovered.length && currentGeneration === authGeneration) {
        const saved = library.get(r.id);
        if (saved?.transcriptStatus === "pending") processRecording(saved);
      }
    });
  }
  if (remote) {
    btn("Copy link", () => {
      resetReceipt();
      return copyText(C.shareURL(r, CLOUD_CONFIG));
    }, "primary");
    btn("Open", () => window.open(C.shareURL(r, CLOUD_CONFIG), "_blank", "noopener"));
  }
  if (!busy && C.isMeeting(r)) {
    bits.push("Transcript: " + r.transcriptStatus);
    meta.textContent = bits.join(" · ");
    btn("Meeting notes", () => openMeetingNotes(r));
  }
  if (!busy && !C.isMeeting(r) && !r.localImport) {
    const sharedTranscript = r.playback.mp4 && remote && C.canTranscribeSharedRecording(CLOUD_CONFIG, r);
    bits.push(transcriptionProgress.get(r.id) || (sharedTranscript ? "Transcript on shared video" : "Transcript: " + r.transcriptStatus));
    meta.textContent = bits.join(" · ");
    if (r.transcriptStatus === "ready") btn("Transcript", () => downloadTranscript(r.id));
    if (!sharedTranscript && !transcriptionJobs.has(r.id)) btn(r.transcriptStatus === "ready" ? "Transcribe again" : "Transcribe", () => processRecording(r));
  }
  if (!busy) {
    btn("Play locally", () => openLocalPlayback(r));
    btn("Download", () => download(r));
  }
  if (!busy && r.upload !== "uploaded" && !publisher.uploads.has(r.id)) {
    const meeting = C.isMeeting(r);
    const tabSave = tabEntry && !meeting && r.upload === "localOnly";
    const uploadLabel = meeting ? "Share video…" : r.upload === "localOnly" ? "Upload" : "Retry upload";
    btn(tabSave ? (user ? "Save online" : "Sign in to save online") : uploadLabel, async () => {
      if (meeting && !window.confirm("Upload this meeting video and transcript to Reel sharing? This creates a share link. Sending notes to Notion is separate.")) return;
      if (C.canTranscribeSharedRecording(CLOUD_CONFIG, r) &&
          !window.confirm("Upload this video and create a share link? Audio from the shared video may be sent to OpenAI to create its transcript.")) return;
      const login = !user ? signIn() : null;
      resetReceipt();
      const copy = pendingLinkCopy();
      try {
        const expectedOwnerUID = login ? await login : user?.uid;
        const generation = authGeneration;
        const consentIsCurrent = () => user?.uid === expectedOwnerUID && authGeneration === generation;
        const current = library.get(r.id);
        if (!expectedOwnerUID || !consentIsCurrent() || !current || !visibleToCurrentAccount(current)) return;
        toast("Preparing share link…");
        let presenting;
        const present = shared => {
          if (!presenting && shared && consentIsCurrent()) presenting = copy.ready(C.shareURL(shared, CLOUD_CONFIG));
        };
        const published = await publisher.publish(current, { allowMeetingShare: meeting, expectedOwnerUID, consentIsCurrent,
          onPlayable: current.tabCapture ? present : null });
        if (published) present(library.get(r.id));
        await presenting;
      } catch (error) {
        console.error("Sharing saved recording failed", error);
        toast("Couldn’t share the recording. It is saved in this browser. Retry from your recordings.", true);
      } finally { copy.cancel(); }
    });
  }
  if (!busy && r.upload === "uploaded") btn("Sharing…", () => openShare(r));
  if (!busy && !r.localImport) btn("Trim…", () => openTrim(r));
  if (!busy && !r.localImport && !C.isMeeting(r) && window.VideoDecoder && window.VideoEncoder) {
    btn("Cut…", () => openCuts(r).catch(e => toast(e.message, true)));
  }
  if (!transcriptionJobs.has(r.id) && !publisher.uploads.has(r.id) && !notionJobs.has(r.id) && !activeHere && recovery !== "active") btn("Delete", async () => {
    if (!window.confirm(`Delete “${r.title}”?${C.isMeeting(r) ? " Local video and its portal entry will be removed; Notion notes remain." : ""}${remote ? " The link will stop working." : ""}`)) return;
    if (await publisher.delete(r)) {
      if (C.isMeeting(r) && r.meeting.ownerUID === user?.uid) removeMeetingMetadata(r).catch(() => toast("Local recording deleted. The portal entry could not be removed yet.", true));
      toast("Deleted");
    }
  });
  body.appendChild(actions);
  li.appendChild(body);
  return li;
}

async function localVideo(r) {
  return r.trim ? publisher.trimmedCopy(r) : store.getFile(r.id, C.File.video);
}

async function download(r) {
  const generation = authGeneration;
  r = library.get(r.id);
  if (!r || !visibleToCurrentAccount(r)) return;
  try {
    const b = await localVideo(r);
    if (generation !== authGeneration || !library.get(r.id) || !visibleToCurrentAccount(r)) return;
    if (!b) { toast("video.mp4 isn't in this browser.", true); return; }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(b);
    a.download = C.attachmentDisposition(r.title).match(/filename="(.*)"/)[1];
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  } catch (e) {
    if (generation === authGeneration) toast("Couldn't prepare the download: " + e.message, true);
  }
}

let importAccount = null;
const importButton = $("import-video"), localVideoFile = $("local-video-file");
importButton.addEventListener("click", () => {
  if (!user) { toast("Sign in to import an MP4.", true); return; }
  importAccount = { uid: user.uid, generation: authGeneration };
  localVideoFile.click();
});
localVideoFile.addEventListener("change", async () => {
  const file = localVideoFile.files[0], account = importAccount;
  localVideoFile.value = "";
  importAccount = null;
  if (!file) return;
  importButton.disabled = true;
  const video = document.createElement("video");
  let url;
  try {
    const current = await session.session();
    if (!current || current.uid !== account?.uid || authGeneration !== account.generation) {
      throw new Error("Your account changed. Choose the file again.");
    }
    if (!file.size || !/\.mp4$/i.test(file.name)) throw new Error("Choose a playable MP4 video.");
    url = URL.createObjectURL(file);
    video.preload = "metadata";
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("This browser couldn't read that MP4."));
      video.src = url;
    });
    await library.importLocalVideo(file, { durationSeconds: video.duration, width: video.videoWidth, height: video.videoHeight }, current);
    if (current.isCurrent()) toast("Saved in this browser. Use Upload to create a new share.");
  } catch (err) {
    toast(err.message, true);
  } finally {
    video.onloadedmetadata = video.onerror = null;
    video.removeAttribute("src");
    video.load();
    if (url) URL.revokeObjectURL(url);
    importButton.disabled = false;
  }
});

// ---------------------------------------------------------------- local transcription + authenticated meeting Notion delivery
const transcriptionJobs = new Map();
const transcriptionProgress = new Map();
const notionJobs = new Set();
let transcriptionQueue = Promise.resolve();
let notesRecordingID = null;
const MEETING_SERVICE = CLOUD_CONFIG.meetingServiceURL;
const SPEECH_SERVICE = CLOUD_CONFIG.speechServiceURL;
const DELIVERY_SERVICE = CLOUD_CONFIG.deliveryServiceURL;
const deliveryCalendarEvents = new Map();
let deliveryInvitesRequest = 0;

const portalJobs = new Map();
function syncMeetingMetadata(recording) {
  const id = recording.id;
  const task = (portalJobs.get(id) || Promise.resolve()).catch(() => {}).then(async () => {
    const r = library.get(id);
    if (!r || !C.isMeeting(r) || !r.meeting.ownerUID || r.meeting.ownerUID !== user?.uid) return;
    const current = await session.session();
    if (!current || current.uid !== r.meeting.ownerUID) return;
    try {
      const token = await current.getIdToken();
      if (user?.uid !== r.meeting.ownerUID) return;
      const response = await fetch(MEETING_SERVICE + "/meetings", { method: "POST", headers: {
        "Authorization": "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ id: r.id, title: r.title, started_at: r.createdAt.toISOString(), duration_seconds: r.durationSeconds,
          transcript_status: r.transcriptStatus, recording_source: "browser",
          ...(!r.recordingNonce || r.recordingOwnerUID ? { share_id: r.shareID } : {}) }), signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error("Portal sync failed");
      await store.updateRow(id, { portalSynced: true });
    } catch { await store.updateRow(id, { portalSynced: false }); }
  });
  portalJobs.set(id, task);
  task.finally(() => { if (portalJobs.get(id) === task) portalJobs.delete(id); });
  return task;
}
async function removeMeetingMetadata(r) {
  await portalJobs.get(r.id);
  const current = await session.session();
  if (!current || current.uid !== r.meeting.ownerUID) return;
  const response = await fetch(MEETING_SERVICE + "/meetings/" + encodeURIComponent(r.id), {
    method: "DELETE", headers: { "Authorization": "Bearer " + await current.getIdToken() }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("Portal sync failed");
}
function processRecording(recording, { resumeNotes = false, captions = [] } = {}) {
  if (recording?.localImport) return Promise.resolve();
  if (!recording || !["complete", "recovered"].includes(recording.captureState)) return Promise.resolve();
  if (publicSignup && (C.isMeeting(recording) || !visibleToCurrentAccount(recording))) return Promise.resolve();
  if (C.isMeeting(recording) && (!visibleToCurrentAccount(recording) || !recording.meeting?.ownerUID)) return Promise.resolve();
  if (transcriptionJobs.has(recording.id)) return transcriptionJobs.get(recording.id);
  const id = recording.id;
  const expectedOwnerUID = user?.uid ?? null, expectedGeneration = authGeneration;
  transcriptionProgress.set(id, C.isMeeting(recording) ? "Waiting to send meeting audio securely to OpenAI…" : "Waiting for local transcription…");
  const task = transcriptionQueue.catch(() => {}).then(async () => {
    const run = async () => {
    let r = library.get(id);
    if (!r) { transcriptionJobs.delete(id); transcriptionProgress.delete(id); return; }
    const meeting = C.isMeeting(r);
    const stillOwner = () => expectedOwnerUID && r?.meeting?.ownerUID === expectedOwnerUID &&
      authGeneration === expectedGeneration && user?.uid === expectedOwnerUID && visibleToCurrentAccount(r);
    if (meeting && !stillOwner()) return;
    r.transcriptStatus = "pending";
    try {
      if (!await library.updateExisting(r)) return;
      if (meeting && !stillOwner()) return;
      if (meeting && r.meeting.deliveryStatus) {
        r.meeting.deliveryRetryAt = new Date(Date.now()+300000).toISOString();
        if (!await library.updateExisting(r)) return;
      }
      const blob = resumeNotes ? null : await store.getFile(id, C.File.video);
      const authorize = async () => {
        const currentRow = library.get(id), current = await session.session();
        if (!expectedOwnerUID || publisher.deletions.has(id) || authGeneration !== expectedGeneration || user?.uid !== expectedOwnerUID || !currentRow || !C.isMeeting(currentRow) || currentRow.meeting.ownerUID !== expectedOwnerUID || current?.uid !== expectedOwnerUID || !await store.getRow(id)) {
          throw new Error("Sign in as the meeting owner to send audio to OpenAI.");
        }
        const token = await current.getIdToken();
        const latestRow = library.get(id);
        if (publisher.deletions.has(id) || authGeneration !== expectedGeneration || user?.uid !== expectedOwnerUID || !latestRow || !C.isMeeting(latestRow) || latestRow.meeting.ownerUID !== expectedOwnerUID || !await store.getRow(id)) {
          throw new Error("Sign in as the meeting owner to send audio to OpenAI.");
        }
        return token;
      };
      const result = resumeNotes
        ? JSON.parse(await (await store.getFile(id, C.File.transcriptJSON)).text())
        : meeting ? await transcribeCloudMeeting(blob, { serviceURL: SPEECH_SERVICE, authorize, title: r.title,
          captions: await captions,
          keywords: [...((await store.getRow(id))?.terms || []), "Notion", "Fireflies", "Sybill",
            ...(r.meeting?.attendees || []).map(email => email.split("@")[0].replace(/[._+-]/g, " ").trim()).filter(Boolean)],
          onProgress: (p) => {
          transcriptionProgress.set(id, p.message || "Sending meeting audio securely to OpenAI…");
          if (notesRecordingID === id) $("meeting-notes-status").textContent = transcriptionProgress.get(id);
          renderList();
        } })
        : await transcribeMeeting(blob, { language: settings.transcriptionLanguage, onProgress: (p) => {
        transcriptionProgress.set(id, p.message || "Transcribing locally…");
        if (notesRecordingID === id) $("meeting-notes-status").textContent = transcriptionProgress.get(id);
        renderList();
      } });
      r = library.get(id);
      if (!r) return;
      // Keep caption alternatives and private revisions outside files that can be published.
      const alternatives = {};
      if (meeting && !resumeNotes) result.segments.forEach((turn, index) => {
        if (turn.caption_alternative) alternatives[index] = turn.caption_alternative;
        delete turn.caption_alternative;
      });
      const transcript = { schemaVersion: 1, id, title: r.title, language: result.language, engine: result.engine,
        createdAt: r.createdAt.toISOString(), durationSeconds: r.durationSeconds, text: result.text, segments: result.segments,
        ...(result.timingGranularity ? { timingGranularity: result.timingGranularity } : {}) };
      if (publisher.deletions.has(id) || (meeting && authGeneration !== expectedGeneration)) return;
      if (!await store.putTranscript(id, new Blob([JSON.stringify(transcript)], { type: "application/json" }),
        new Blob([C.transcriptText(transcript)], { type: "text/plain" }))) return;
      // Uploading continues during local inference/file writes. Preserve its latest state.
      r = library.get(id);
      if (!r) return;
      r.transcriptStatus = result.segments.length ? "ready" : "none";
      if (meeting && !result.segments.length && r.meeting.deliveryStatus) r.meeting.deliveryStatus = "noSpeech";
      r.summary = meeting ? null : (result.segments.length ? result.summary : null);
      r.summaryEngine = meeting ? null : "extractive";
      if (!await library.updateExisting(r)) return;
      await store.updateRow(id, { [meeting ? "meetingError" : "transcriptionError"]: null,
        ...(meeting && !resumeNotes ? { alternatives, originalActions: [], transcriptVersion: crypto.randomUUID() } : {}) });
      if (meeting) {
        syncMeetingMetadata(r);
        let notesReady = false;
        if (result.text) {
          try {
            transcriptionProgress.set(id, "Creating AI meeting notes…");
            if (notesRecordingID === id) $("meeting-notes-status").textContent = transcriptionProgress.get(id);
            const notes = await summarizeCloudMeeting({ serviceURL: SPEECH_SERVICE, authorize, includeEvidence: true, text: result.segments.map(s => s.text).join(" "), title: r.title, attendees: r.meeting?.attendees || [] });
            r = library.get(id);
            if (r) {
              r.summary = notes.summary || ""; r.summaryEngine = notes.summaryEngine;
              if (!await library.updateExisting(r, { originalActions: notes.action_items || [] })) return;
              notesReady = true;
            }
          } catch (summaryError) {
            await store.updateRow(id, { meetingError: "Transcript saved; AI meeting notes failed: " + (summaryError.message || "request failed") });
          }
        }
        toast(!result.segments.length ? "No speech was detected. Meeting video stays local."
          : notesReady ? "Meeting transcript and AI notes are ready. Video stays local."
            : "Meeting transcript is ready; AI notes failed. Video stays local.", !notesReady);
        if (notesReady && r?.meeting.deliveryStatus && r.meeting.deliveryStatus !== "confirmed" && r.meeting.ownerUID === user?.uid) await sendMeetingDelivery(r, {lockHeld:true});
      } else {
        toast(result.segments.length ? "Transcript saved in this browser." : "No speech was detected.");
        await publisher.refreshTranscript(id, expectedOwnerUID);
      }
    } catch (e) {
      r = library.get(id);
      if (meeting && !stillOwner()) return;
      // Delivery errors must not turn a successfully saved local transcript into a failure.
      if (r && r.transcriptStatus === "pending") { r.transcriptStatus = "failed"; if (!await library.updateExisting(r)) return; }
      if (r && meeting) syncMeetingMetadata(r);
      const message = e.message || (meeting ? "Cloud meeting transcription failed. Your video is saved; choose Transcribe to retry." : "Local transcription failed. Your video is saved; choose Transcribe to retry.");
      await store.updateRow(id, { [meeting ? "meetingError" : "transcriptionError"]: message });
      if (r && !meeting && r.transcriptStatus === "failed") {
        await publisher.refreshTranscript(id, expectedOwnerUID).catch(() => {});
      }
      toast(message, true);
    } finally {
      transcriptionJobs.delete(id); transcriptionProgress.delete(id); renderList();
      if (notesRecordingID === id && $("meeting-notes-dialog").open) await refreshMeetingNotes();
    }
    };
    if (!C.isMeeting(recording)) return run();
    return withMeetingLock(id, async () => {
      const latest = await library.refresh(id);
      if (!latest || !visibleToCurrentAccount(latest) || latest.meeting?.ownerUID !== expectedOwnerUID ||
          authGeneration !== expectedGeneration || user?.uid !== expectedOwnerUID) return;
      if (!resumeNotes && latest.transcriptStatus === "ready" && (await store.getRow(id))?.privateNotes) {
        toast("The original transcript is protected because this meeting has a private copy.", true);
        return;
      }
      if (recording.transcriptStatus !== "ready" && latest.transcriptStatus === "ready" && latest.summaryEngine === "OpenAI gpt-6.1-sol" && latest.summary) {
        if (["pending","failed"].includes(latest.meeting?.deliveryStatus)) await sendMeetingDelivery(latest, {lockHeld:true});
        return;
      }
      return run();
    });
  }).finally(() => { transcriptionJobs.delete(id); transcriptionProgress.delete(id); renderList(); });
  transcriptionJobs.set(id, task); transcriptionQueue = task;
  return task;
}
async function downloadTranscript(id) {
  const blob = await store.getFile(id, C.File.transcriptText);
  if (!blob) return;
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "transcript.txt"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
function meetingAuthorization(id, owner, generation) {
  return async () => {
    const valid = () => {
      const row = library.get(id);
      return authGeneration === generation && user?.uid === owner && !publisher.deletions.has(id) && row?.meeting?.ownerUID === owner;
    };
    if (!valid()) throw new Error("Sign in as the meeting owner to deliver notes.");
    if (!await store.getRow(id)) throw new Error("The recording was deleted.");
    const current = await session.session();
    if (!valid() || current?.uid !== owner) throw new Error("The meeting owner changed.");
    const token = await current.getIdToken();
    if (!valid() || !await store.getRow(id)) throw new Error("The recording or account changed.");
    return token;
  };
}
function withMeetingLock(id, run) {
  if (!navigator.locks) return Promise.reject(new Error("Use a current browser to process meeting notes safely."));
  return navigator.locks.request("reel-meeting-processing:" + id, run);
}
async function sendMeetingDelivery(recording, {lockHeld=false}={}) {
  if (publicSignup) return;
  if (!lockHeld && recording) {
    const generation=authGeneration, owner=recording.meeting?.ownerUID;
    return withMeetingLock(recording.id, async () => {
      const latest=await library.refresh(recording.id);
      if (!latest || generation!==authGeneration || user?.uid!==owner) throw new Error("The recording or account changed.");
      return sendMeetingDelivery(latest,{lockHeld:true});
    });
  }
  let r = recording && library.get(recording.id);
  if (!r || !C.isMeeting(r) || r.transcriptStatus !== "ready" || !r.summary) throw new Error("Finish the transcript and AI meeting notes before delivery.");
  if (!r.meeting.deliveryStatus) throw new Error("Automatic delivery applies to new Reel meetings. Older notes keep their original delivery history.");
  if (notionJobs.has(r.id)) return;
  const owner = r.meeting.ownerUID, generation = authGeneration;
  const authorize = meetingAuthorization(r.id, owner, generation);
  notionJobs.add(r.id);
  try {
    await authorize();
    const blob = await store.getFile(r.id, C.File.transcriptJSON);
    const transcript = JSON.parse(await blob.text());
    r = library.get(r.id);
    if (!r || !visibleToCurrentAccount(r) || authGeneration !== generation || user?.uid !== owner) return;
    r.meeting.deliveryStatus = "pending"; r.meeting.deliveryError = null;
    r.meeting.deliveryRetryAt = new Date(Date.now() + 300000).toISOString();
    r.meeting.deliveryPayload = C.meetingDeliveryPayload(r, transcript);
    if (!await library.updateExisting(r)) return;
    const result = await deliverMeeting({allowedEmailDomain: CLOUD_CONFIG.allowedEmailDomain, serviceURL: DELIVERY_SERVICE, authorize,
      payload: JSON.parse(r.meeting.deliveryPayload)});
    r = library.get(r.id);
    if (!r || authGeneration !== generation || user?.uid !== owner) return;
    r.meeting.deliveryReceipt = result; r.meeting.deliveryStatus = "confirmed";
    r.meeting.deliveryError = null; r.meeting.deliveryRetryAt = null;
    if (!await library.updateExisting(r, {meetingError:null})) return;
    toast("Meeting notes saved. Summary email sent.");
    return result;
  } catch (error) {
    r = recording && library.get(recording.id);
    if (r && visibleToCurrentAccount(r) && authGeneration === generation && r.meeting.ownerUID === owner) {
      const needsCalendar = error.code === "calendar_selection_required";
      r.meeting.deliveryStatus = needsCalendar ? "calendarSelectionRequired" : "failed";
      r.meeting.deliveryError = error.message;
      r.meeting.deliveryRetryAt = needsCalendar ? null : new Date(Date.now() + 300000).toISOString();
      await library.updateExisting(r);
    }
    throw error;
  } finally {
    notionJobs.delete(recording.id);
    if (notesRecordingID === recording.id && $("meeting-notes-dialog").open && !notesView?.editing) await refreshMeetingNotes();
  }
}
function resumeMeetingDelivery() {
  if (publicSignup || !user) return;
  for (const r of library.list()) {
    if (!C.isMeeting(r) || r.meeting.ownerUID !== user.uid || !["pending","failed"].includes(r.meeting.deliveryStatus) ||
        !["complete","recovered"].includes(r.captureState) || transcriptionJobs.has(r.id) || notionJobs.has(r.id) ||
        (r.meeting.deliveryRetryAt && new Date(r.meeting.deliveryRetryAt).getTime() > Date.now())) continue;
    if (r.transcriptStatus === "ready" && r.summaryEngine === "OpenAI gpt-6.1-sol" && r.summary) {
      sendMeetingDelivery(r).catch(error => toast(error.message,true));
    } else processRecording(r, {resumeNotes:r.transcriptStatus === "ready"});
  }
}
function resetDeliveryInvites() {
  deliveryInvitesRequest++;
  deliveryCalendarEvents.clear();
  $("meeting-calendar-invite").replaceChildren(new Option("Manual meeting — private Calls and recap to you", ""));
  $("meeting-calendar-status").textContent = "Sign in to choose the calendar invitation for team recaps.";
}
async function loadDeliveryInvites() {
  if (publicSignup) return;
  resetDeliveryInvites();
  const owner = user?.uid, generation = authGeneration, request = deliveryInvitesRequest;
  if (!owner) return;
  const select = $("meeting-calendar-invite"), status = $("meeting-calendar-status");
  status.textContent = "Loading calendar invitations…";
  const authorize = async () => {
    if (user?.uid !== owner || authGeneration !== generation) throw new Error("Calendar account changed.");
    const current = await session.session();
    if (current?.uid !== owner) throw new Error("Calendar account changed.");
    const token = await current.getIdToken();
    if (user?.uid !== owner || authGeneration !== generation) throw new Error("Calendar account changed.");
    return token;
  };
  try {
    const events = await listDeliveryCalendar({serviceURL:DELIVERY_SERVICE,authorize});
    if (user?.uid !== owner || authGeneration !== generation || deliveryInvitesRequest !== request) return;
    for (const event of events) {
      deliveryCalendarEvents.set(event.id,event);
      select.add(new Option(event.title + " — " + new Date(event.start).toLocaleString(),event.id));
    }
    status.textContent = events.length ? "Choose the invitation to send recaps to its invitees." : "No eligible invitations from your selected Google calendars. Manual meetings send a recap only to you.";
  } catch {
    if (user?.uid === owner && authGeneration === generation && deliveryInvitesRequest === request) {
      status.textContent = "Calendar invitations are unavailable. Team delivery requires a verified invitation; manual meetings send a recap only to you.";
    }
  }
}
$("meeting-calendar-invite").onchange = () => {
  const event = deliveryCalendarEvents.get($("meeting-calendar-invite").value);
  if (event) {$("meeting-title").value=event.title;$("meeting-attendees").value=(event.attendees || []).join(", ");}
};
setInterval(resumeMeetingDelivery,60000);
let notesView = null;
function clearNotesView() {
  notesView = null;
  notesRecordingID = null;
  for (const control of $("meeting-private").querySelectorAll("button")) control.disabled = false;
  $("meeting-notion-link").removeAttribute("href");
  for (const id of ["meeting-notes-title", "meeting-notes-status", "meeting-notion-status", "meeting-summary", "meeting-transcript", "meeting-sources", "meeting-speakers"]) $(id).replaceChildren();
}
$("meeting-notes-dialog").addEventListener("close", clearNotesView);

async function openMeetingNotes(r) {
  if (!visibleToCurrentAccount(r)) return;
  notesRecordingID = r.id;
  await refreshMeetingNotes();
  if (notesRecordingID === r.id && !$("meeting-notes-dialog").open) {
    $("meeting-notes-dialog").showModal();
    $("meeting-notes-dialog").scrollTop = 0;
  }
}
function actionButton(label, click) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.onclick = click;
  return button;
}

function renderTurns(view, editing = false) {
  const { recording, transcript, alternatives, actions } = view;
  const container = $("meeting-transcript"), sources = $("meeting-sources"), speakers = $("meeting-speakers");
  container.replaceChildren();
  sources.replaceChildren();
  speakers.replaceChildren();
  view.editing = editing;
  view.names = new Map();
  view.inputs = [];
  $("meeting-edit").textContent = editing ? "Save private copy" : "Edit transcript";
  $("meeting-regenerate").textContent = editing ? "Cancel edits" : "Regenerate summary and actions";
  $("meeting-original").hidden = !view.hasCopy || editing;
  $("meeting-original").textContent = view.private ? "View original" : "View private copy";
  $("meeting-edit").hidden = $("meeting-regenerate").hidden = view.hasCopy && !view.private;
  $("meeting-revision-notice").textContent = editing
    ? "Changing a speaker name updates all their turns. Edits stay in this browser and never resend notes."
    : view.private ? "Private copy in this browser. Regenerating sends the corrected words to OpenAI. The original and previous deliveries stay unchanged."
    : "Original transcript. Edits and regenerated notes stay in a separate copy in this browser. Regenerating sends transcript text to OpenAI.";
  $("meeting-retranscribe").disabled = view.hasCopy || editing || transcriptionJobs.has(recording.id);
  $("meeting-send-notion").hidden = editing || view.private;
  $("meeting-download-transcript").disabled = editing;
  if (transcript.timingGranularity) {
    const notice = document.createElement("p");
    notice.className = "small muted";
    notice.textContent = transcript.timingGranularity === "chunk"
      ? "Some timestamps are approximate audio chunk boundaries." : "Speaker turns and timestamps are estimates. Select a time to hear the original.";
    container.append(notice);
  }
  const rows = transcript.segments.map((turn, index) => {
    const row = document.createElement("p");
    const time = fmt(turn.start);
    const play = actionButton(time, () => openLocalPlayback(recording, turn.start));
    play.setAttribute("aria-label", "Play from " + time);
    row.append(play, " ");
    if (turn.speaker_label) {
      const who = document.createElement("strong");
      who.textContent = C.transcriptSpeaker(turn);
      row.append(who, " ");
      if (editing && !view.names.has(view.groups[index])) {
        const label = document.createElement("label"), name = document.createElement("input");
        name.value = turn.speaker_label;
        name.maxLength = 80;
        label.append("Rename " + who.textContent, name);
        speakers.append(label);
        view.names.set(view.groups[index], name);
      }
    }
    if (editing) {
      const field = document.createElement("textarea");
      field.value = turn.text;
      field.rows = 3;
      field.setAttribute("aria-label", "Transcript at " + time);
      view.inputs.push(field);
      row.append(field);
    } else row.append(turn.text);
    if (alternatives?.[index]) {
      const comparison = document.createElement("small");
      comparison.className = "muted";
      comparison.textContent = "Meet caption wording “" + alternatives[index] + "”";
      row.append(document.createElement("br"), comparison);
    }
    container.append(row);
    return play;
  });
  if (!editing) for (const action of actions) {
    const index = C.actionTurnIndex(transcript.segments, action.evidence);
    if (index < 0) continue;
    const jump = actionButton("Source at " + fmt(transcript.segments[index].start), () => {
      rows[index].focus();
      rows[index].scrollIntoView({block: "center"});
    });
    const line = document.createElement("p");
    line.append(jump, " ", action.task);
    sources.append(line);
  }
}

// Keep this path independent of automatic processing, publication and delivery retries.
async function savePrivateNotes(view, regenerate) {
  if (view !== notesView || view.busy) return;
  const { recording, owner, generation } = view;
  const authorize = meetingAuthorization(recording.id, owner, generation);
  const checkCurrent = async () => {
    const row = await store.getRow(recording.id);
    if (!owner || row?.json?.meeting?.ownerUID !== owner || owner !== user?.uid || generation !== authGeneration ||
        view !== notesView || publisher.deletions.has(recording.id) || row.transcriptVersion !== view.version ||
        row.privateNotes?.revision !== view.revision) throw new Error("The account or notes changed. Reopen this meeting before editing.");
  };
  view.busy = true;
  for (const control of $("meeting-private").querySelectorAll("button, input")) control.disabled = true;
  for (const field of view.inputs) field.disabled = true;
  $("meeting-notes-status").textContent = regenerate ? "Regenerating private notes…" : "Saving private copy…";
  try {
    await withMeetingLock(recording.id, async () => {
      await checkCurrent();
      const transcript = structuredClone(view.transcript);
      if (!regenerate) {
        transcript.segments.forEach((turn, i) => {
          turn.text = view.inputs[i].value.trim();
          if (!turn.text) throw new Error("Each turn needs some text.");
          if (!turn.speaker_label) return;
          const name = view.names.get(view.groups[i]).value.trim();
          if (!name || /[<>\x00-\x1f\x7f]/.test(name)) throw new Error("Enter a speaker name without angle brackets.");
          if (name !== turn.speaker_label) Object.assign(turn, { speaker_label: name, label_source: "edited" });
        });
      }
      transcript.text = transcript.segments.map(turn => turn.text).join(" ");
      const notes = regenerate ? await summarizeCloudMeeting({ serviceURL: SPEECH_SERVICE, authorize, includeEvidence: true,
        text: transcript.text, title: recording.title, attendees: recording.meeting.attendees }) : null;
      await checkCurrent();
      // A label-only correction does not change the words used to produce notes.
      const unchangedText = transcript.segments.every((turn, index) => turn.text === view.transcript.segments[index].text);
      const privateNotes = { owner, revision: crypto.randomUUID(), transcript,
        summary: notes?.summary || (unchangedText ? view.summary : ""),
        actions: notes?.action_items || (unchangedText ? view.actions : []) };
      await store.updateRow(recording.id, { privateNotes });
    });
    if (notesView === view) await refreshMeetingNotes();
  } catch (error) {
    if (notesView === view) $("meeting-notes-status").textContent = error.message;
  } finally {
    view.busy = false;
    if (view.generation === authGeneration && notesRecordingID === recording.id) {
      for (const control of $("meeting-private").querySelectorAll("button, input")) control.disabled = false;
      for (const field of view.inputs) field.disabled = false;
    }
  }
}
$("meeting-edit").onclick = () => {
  if (notesView?.editing) return savePrivateNotes(notesView, false);
  if (notesView) renderTurns(notesView, true);
};
$("meeting-regenerate").onclick = () => {
  if (notesView?.editing) return refreshMeetingNotes();
  if (notesView) return savePrivateNotes(notesView, true);
};
$("meeting-original").onclick = () => refreshMeetingNotes(notesView?.private);

async function refreshMeetingNotes(showOriginal = false) {
  const r = library.get(notesRecordingID), generation = authGeneration, owner = user?.uid;
  if (!visibleToCurrentAccount(r)) return clearNotesView();
  const [row, blob, json] = await Promise.all([store.getRow(r.id), store.getFile(r.id, C.File.transcriptText), store.getFile(r.id, C.File.transcriptJSON)]);
  if (generation !== authGeneration || r.id !== notesRecordingID) return;
  if (!visibleToCurrentAccount(row?.json)) return clearNotesView();
  const isOwner = !!owner && r.meeting?.ownerUID === owner && row.json.meeting?.ownerUID === owner;
  let original;
  if (isOwner && json) {
    try { original = JSON.parse(await json.text()); }
    catch { /* A damaged structured transcript can still have a readable text download. */ }
  }
  const text = blob ? await blob.text() : "No transcript yet. The video is saved locally. Choose Transcribe to retry.";
  if (generation !== authGeneration || r.id !== notesRecordingID || !row) return;
  notesView = null;
  $("meeting-notes-title").textContent = r.title;
  $("meeting-notes-status").textContent = transcriptionProgress.get(r.id) || row.meetingError || ("Transcript: " + r.transcriptStatus);
  $("meeting-summary").textContent = r.summary || "Summary appears after transcription.";
  $("meeting-transcript").textContent = text;
  $("meeting-sources").replaceChildren();
  $("meeting-speakers").replaceChildren();
  $("meeting-private").hidden = true;
  $("meeting-send-notion").hidden = false;
  const receipt = r.meeting?.deliveryReceipt;
  $("meeting-notion-status").textContent = receipt?.verified ? "Meeting notes saved. Summary email sent."
    : !r.meeting?.deliveryStatus ? "Older recordings keep their original delivery history. Automatic delivery applies to new meetings."
    : r.meeting.deliveryStatus === "noSpeech" ? "No speech was detected. The video is saved; notes were not sent."
    : r.meeting?.deliveryError || "Meeting delivery has not been confirmed yet.";
  const notionLink = $("meeting-notion-link");
  const safeNotionURL = receipt?.verified && /^https:\/\/(?:www\.notion\.so|notion\.so|app\.notion\.com)\//.test(receipt.url || "");
  notionLink.hidden = !safeNotionURL;
  if (safeNotionURL) notionLink.href = receipt.url;
  $("meeting-retranscribe").disabled = transcriptionJobs.has(r.id);
  $("meeting-send-notion").textContent = "Deliver notes / retry";
  $("meeting-send-notion").disabled = !r.meeting?.deliveryStatus || r.transcriptStatus !== "ready" || !r.summary || notionJobs.has(r.id);
  $("meeting-download-transcript").disabled = !blob;
  if (original?.segments?.length && r.transcriptStatus === "ready" && !transcriptionJobs.has(r.id) && !notionJobs.has(r.id)) {
    const copy = row.privateNotes?.owner === owner && !showOriginal ? row.privateNotes : null;
    $("meeting-private").hidden = false;
    if (copy) {
      $("meeting-summary").textContent = copy.summary || "Transcript saved. Regenerate the summary and action items from your edits.";
      if (receipt?.verified) $("meeting-notion-status").textContent = "The original notes were sent. This private copy stays in this browser.";
    }
    notesView = { recording: r, generation, owner, private: !!copy, hasCopy: !!row.privateNotes,
      version: row.transcriptVersion, revision: row.privateNotes?.revision,
      summary: copy?.summary ?? r.summary, transcript: copy?.transcript || original, alternatives: row.alternatives, actions: copy?.actions || row.originalActions || [],
      groups: original.segments.map(turn => JSON.stringify([turn.label_source, turn.speaker_label])) };
    renderTurns(notesView);
  }
}
$("meeting-notes-close").onclick = () => $("meeting-notes-dialog").close();
$("meeting-retranscribe").textContent = "Transcribe with OpenAI";
$("meeting-retranscribe").onclick = async () => {
  let r = library.get(notesRecordingID);
  if (!visibleToCurrentAccount(r)) return;
  try {
    if (!r.meeting?.ownerUID) {
      const current = await session.session();
      if (!current || current.uid !== user?.uid) throw new Error("Sign in to Reel to transcribe this meeting with OpenAI.");
      await current.getIdToken();
      const latest = library.get(r.id);
      if (!latest || !C.isMeeting(latest) || latest.meeting.ownerUID || current.uid !== user?.uid) throw new Error("The meeting owner changed. Open the meeting again.");
      latest.meeting.ownerUID = current.uid;
      if (!await library.updateExisting(latest)) throw new Error("The meeting is no longer available.");
      r = library.get(latest.id);
      if (!current.isCurrent() || r?.meeting?.ownerUID !== current.uid) throw new Error("The meeting owner changed. Open the meeting again.");
    }
    processRecording(r);
    refreshMeetingNotes();
  } catch (error) { toast(error.message, true); }
};
$("meeting-send-notion").onclick = async () => {
  try { await sendMeetingDelivery(library.get(notesRecordingID)); }
  catch (e) { $("meeting-notion-status").textContent = e.message; toast(e.message, true); }
};
$("meeting-download-transcript").onclick = async () => {
  const view = notesView, id = notesRecordingID, generation = authGeneration;
  if (!visibleToCurrentAccount(library.get(id)) || (view && view.owner !== user?.uid)) return;
  const blob = view?.private ? new Blob([C.transcriptText(view.transcript)], { type: "text/plain" })
    : await store.getFile(id, C.File.transcriptText);
  const row = await store.getRow(id);
  if (!blob || generation !== authGeneration || id !== notesRecordingID || !visibleToCurrentAccount(row?.json)) return;
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "meeting-transcript.txt"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
};

// ---------------------------------------------------------------- dialogs

function openShare(r) {
  const d = $("share-dialog");
  $("share-title").textContent = r.title + (r.access.key ? " · password protected" : " · anyone with the link") +
    (r.access.expiresAt ? " · expires " + r.access.expiresAt.toLocaleString() : "");
  $("share-password").value = ""; $("share-remove").checked = false; $("share-remove").disabled = !r.access.key;
  $("share-expiry").value = "keep"; $("share-error").hidden = true;
  d.onclose = async () => {
    if (d.returnValue !== "save" || !visibleToCurrentAccount(r)) return;
    const pw = $("share-password").value;
    const password = $("share-remove").checked ? { remove: true } : pw ? { set: pw } : { keep: true };
    const choice = $("share-expiry").value;
    const expiresAt = choice === "keep" ? r.access.expiresAt : C.expiryDate(choice);
    const nextKey = password.remove ? null : password.set || r.access.key;
    if ((r.access.key || r.access.expiresAt) && C.canTranscribeSharedRecording(CLOUD_CONFIG, { ...r, access: { key: nextKey, expiresAt } }) &&
        !window.confirm("Make this recording available to anyone with the link? Audio may be sent to OpenAI to create a transcript.")) return;
    toast("Updating sharing…");
    const expectedOwnerUID = user?.uid, generation = authGeneration;
    const consentIsCurrent = () => user?.uid === expectedOwnerUID && authGeneration === generation;
    try { await publisher.updateAccess(r, password, expiresAt, { expectedOwnerUID, consentIsCurrent }); toast("Sharing updated"); }
    catch (e) { toast(e.message, true); }
  };
  d.showModal();
}

let playbackRequest = 0;
async function openLocalPlayback(r, start = null) {
  const generation = authGeneration, request = ++playbackRequest;
  r = library.get(r.id);
  if (!r || !visibleToCurrentAccount(r)) return;
  let blob;
  try { blob = start == null ? await localVideo(r) : await store.getFile(r.id, C.File.video); }
  catch (e) {
    if (generation === authGeneration && request === playbackRequest) toast("Couldn't prepare local playback: " + e.message, true);
    return;
  }
  if (generation !== authGeneration || request !== playbackRequest || !library.get(r.id) || !visibleToCurrentAccount(r)) return;
  if (!blob) { toast("The local video is missing from this browser.", true); return; }
  const dialog = $("play-dialog"), video = $("play-video"), status = $("play-status");
  const url = URL.createObjectURL(blob);
  $("play-title").textContent = r.title;
  status.textContent = start !== null ? "Original recording at " + fmt(start) : r.trim ? "Trimmed copy. Playback begins at the keyframe at or before your selected start." : "";
  video.onerror = () => { status.textContent = "This browser couldn't play the video. Try downloading it."; };
  dialog.onclose = () => {
    video.pause(); video.removeAttribute("src"); video.load(); URL.revokeObjectURL(url);
    $("play-title").textContent = status.textContent = "";
    video.onerror = null;
  };
  video.src = url;
  if (start !== null) video.currentTime = start;
  dialog.showModal();
  if (start !== null) video.play().catch(() => {});
}

async function openCuts(r) {
  const d = $("cut-dialog"), video = $("cut-video"), status = $("cut-status");
  const generation = authGeneration;
  const current = () => generation === authGeneration && library.get(r.id) && visibleToCurrentAccount(r);
  const [original, row] = await Promise.all([store.getFile(r.id, C.File.video), store.getRow(r.id)]);
  if (d.open || !current()) return;
  if (!original || !row?.log?.segments?.length) return toast("This browser doesn’t have the original recording data.", true);
  const bounds = r.trim || { start: 0, end: r.durationSeconds };
  const from = $("cut-from"), to = $("cut-to"), list = $("cut-list"), preview = $("cut-preview");
  const scan = $("cut-scan"), save = $("cut-save"), back = $("cut-back"), download = $("cut-download");
  const controller = new AbortController(), { signal } = controller;
  const active = () => d.open && !signal.aborted && current();
  let cuts = [], result = null, url, busy = false, stopAt = null;
  const title = C.cleanTitle(r.title + " – edited");
  const fileName = C.attachmentDisposition(title).match(/filename="(.*)"/)[1];
  const selected = () => cuts.filter(c => c.checked);
  const message = s => { if (active()) status.textContent = s; };
  function source(blob, start) {
    video.pause();
    stopAt = null;
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob);
    video.src = url;
    video.currentTime = start;
  }
  function render() {
    $("cut-title").textContent = result ? "Preview edited copy" : "Cut recording";
    $("cut-tools").hidden = !!result;
    back.hidden = download.hidden = !result;
    save.hidden = !result || !user;
    preview.hidden = !!result;
    preview.disabled = busy || !selected().length;
    save.disabled = busy || video.readyState < 1;
    back.disabled = busy;
    for (const control of $("cut-tools").querySelectorAll("input,button")) control.disabled = busy;
    if (busy) return;
    if (result) {
      message("Your copy is ready. Download it or return to adjust the cuts.");
      return;
    }
    const count = selected().length;
    if (!count) return message("Mark a section to remove, then add it to the list.");
    try {
      const duration = keepRanges(bounds, selected()).reduce((sum, range) => sum + range.end - range.start, 0);
      message(`${count} ${count === 1 ? "cut" : "cuts"} selected · Edited length ${duration.toFixed(2)} s`);
    } catch (e) { preview.disabled = true; message(e.message); }
  }
  function showCuts() {
    list.replaceChildren();
    for (const cut of cuts.sort((a, b) => a.start - b.start)) {
      const item = document.createElement("div"), label = document.createElement("label");
      const checkbox = document.createElement("input"), listen = document.createElement("button");
      item.className = "cut-item";
      checkbox.type = "checkbox";
      checkbox.checked = cut.checked;
      checkbox.onchange = () => { cut.checked = checkbox.checked; render(); };
      label.append(checkbox, `${cut.word ? "“" + cut.word + "” · " : ""}${cut.start.toFixed(2)} – ${cut.end.toFixed(2)} s`);
      listen.textContent = "Play section";
      listen.onclick = () => {
        stopAt = cut.end;
        video.currentTime = cut.start;
        video.play().catch(() => message("Use the player to check this section."));
      };
      item.append(label, listen);
      const remove = document.createElement("button");
      remove.textContent = cut.word ? "Dismiss" : "Undo cut";
      remove.onclick = () => { cuts = cuts.filter(c => c !== cut); showCuts(); };
      item.append(remove);
      list.append(item);
    }
    render();
  }
  async function run(work) {
    if (!active() || busy) return;
    busy = true;
    video.pause();
    render();
    let note;
    try { note = await work(); } catch (e) { note = e.message; }
    if (active()) {
      busy = false;
      render();
      if (note) message(note);
    }
  }
  d.onclose = () => {
    controller.abort();
    video.pause();
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
    result = null;
    list.replaceChildren();
    d.onclose = null;
  };
  const on = (id, fn) => $(id).addEventListener("click", fn, { signal });
  on("cut-close", () => d.close());
  for (const field of [from, to]) {
    field.min = bounds.start;
    field.max = bounds.end;
    field.value = "";
  }
  const time = () => Math.max(bounds.start, Math.min(bounds.end, +video.currentTime.toFixed(3)));
  on("cut-in", () => { from.value = time(); });
  on("cut-out", () => { to.value = time(); });
  video.addEventListener("timeupdate", () => {
    if (stopAt != null && video.currentTime >= stopAt) { video.pause(); stopAt = null; }
  }, { signal });
  $("cut-range").addEventListener("submit", event => {
    event.preventDefault();
    const start = from.valueAsNumber, end = to.valueAsNumber;
    if (busy || !active()) return;
    if (end - start < 0.05) return message("Mark an end at least 0.05 seconds after the start.");
    cuts.push({ start, end, checked: true });
    from.value = to.value = "";
    showCuts();
  }, { signal });
  scan.hidden = false;
  $("cut-speech").open = false;
  $("cut-speech").hidden = !row.codecs?.audio;
  on("cut-scan", () => run(async () => {
    const words = await transcribeMeeting(original, { findFillers: true, signal, onProgress: p => message(p.message) });
    if (!active()) return;
    const suggestions = words.filter(c => c.start >= bounds.start && c.end <= bounds.end);
    scan.hidden = true;
    cuts.push(...suggestions.map(c => ({ ...c, checked: false })));
    showCuts();
    return suggestions.length ? "Select the filler words you want to remove." : "No clear filler words found. You can still mark cuts manually.";
  }));
  on("cut-preview", () => run(async () => {
    message("Preparing edited copy…");
    const ranges = keepRanges(bounds, selected());
    const segments = [...row.log.segments].sort((a, b) => a.index - b.index);
    async function* fragments() {
      for (const segment of segments) {
        signal.throwIfAborted();
        yield await store.getBytes(r.id, C.segmentFile(segment.index));
      }
    }
    let count = 0;
    const blob = await cutMP4(await store.getBytes(r.id, C.File.initSegment), fragments(), row.codecs,
      ranges, signal, () => message(`Preparing edited copy… ${Math.round(++count / segments.length * 100)}%`));
    if (!active()) return;
    result = blob;
    source(blob, 0);
  }));
  on("cut-back", () => {
    result = null;
    source(original, bounds.start);
    render();
  });
  on("cut-download", () => {
    if (!result || !active()) return;
    const a = document.createElement("a");
    a.download = fileName;
    a.href = URL.createObjectURL(result);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  });
  video.addEventListener("loadedmetadata", () => { if (result && !busy) save.disabled = false; }, { signal });
  on("cut-save", () => run(async () => {
    const account = await session.session();
    if (!active() || !result) return;
    if (!account) return "Sign in again to save a copy, or download it here.";
    const file = new File([result], fileName, { type: "video/mp4" });
    await library.importLocalVideo(file, { durationSeconds: video.duration, width: video.videoWidth, height: video.videoHeight }, account);
    if (active()) { d.close(); toast("Edited copy saved in this browser. Use Upload to share it."); }
  }));
  $("cut-info").textContent = r.trim
    ? `Edit within the saved trim (${bounds.start} – ${bounds.end} s). The original and its link stay unchanged.`
    : "Remove sections from a new copy. Your original and shared link stay unchanged.";
  source(original, bounds.start);
  d.showModal();
  showCuts();
}

async function openTrim(r) {
  const generation = authGeneration;
  const d = $("trim-dialog"), v = $("trim-video"), form = $("trim-form");
  const b = await store.getFile(r.id, C.File.video);
  r = library.get(r.id);
  if (generation !== authGeneration || !r || !visibleToCurrentAccount(r) || d.open) return;
  if (!b) { toast("video.mp4 isn't in this browser.", true); return; }
  const url = URL.createObjectURL(b);
  const start = $("trim-start"), end = $("trim-end"), error = $("trim-error");
  d.returnValue = "";
  error.textContent = "";
  v.src = url;
  start.max = end.max = String(r.durationSeconds);
  start.value = r.trim ? r.trim.start : 0;
  end.value = r.trim ? Math.min(r.trim.end, r.durationSeconds) : r.durationSeconds;
  const currentTime = () => Math.min(Math.round(v.currentTime * 1000) / 1000, r.durationSeconds);
  $("trim-set-start").onclick = () => { start.value = currentTime(); };
  $("trim-set-end").onclick = () => { end.value = currentTime(); };
  form.onsubmit = event => {
    if (event.submitter?.value !== "save") return;
    if (!Number.isFinite(start.valueAsNumber) || !Number.isFinite(end.valueAsNumber) ||
        start.valueAsNumber < 0 || end.valueAsNumber > r.durationSeconds || end.valueAsNumber - start.valueAsNumber < C.TRIM_MINIMUM) {
      event.preventDefault();
      error.textContent = "Choose start and end times at least half a second apart, within the recording.";
    }
  };
  d.onclose = async () => {
    v.pause(); v.removeAttribute("src"); v.load(); URL.revokeObjectURL(url);
    if (generation !== authGeneration || !library.get(r.id) || !visibleToCurrentAccount(r)) return;
    try {
      if (d.returnValue === "save") await publisher.setTrim(r, start.valueAsNumber, end.valueAsNumber);
      else if (d.returnValue === "clear") await publisher.setTrim(r, 0, r.durationSeconds);
      else return;
      const saved = library.get(r.id);
      if (saved?.trim && C.canTranscribeSharedRecording(CLOUD_CONFIG, r) && saved.transcriptStatus === "pending") processRecording(saved);
      toast(saved?.trim ? "Trim saved" : "Trim removed");
    } catch (e) { toast("Couldn't save trim: " + e.message, true); }
  };
  d.showModal();
}

// Preview owns separate short-lived streams; never keep them during capture.
const preview = createPreview({ video: $("preview"), meter: $("mic-meter"), button: $("preview-toggle"), status: $("preview-status"), getSettings: () => ({ ...settings, mode: captureMode() }), onDevices: fillDevices });
for (const id of ["mode", "camera", "mic", "audio", "camera-on"]) $(id).addEventListener("change", () => preview.stop());
window.addEventListener("pagehide", () => preview.stop());
document.addEventListener("visibilitychange", () => { if (document.hidden) preview.stop(); });

// ---------------------------------------------------------------- boot

async function resumeRecordings(ownerUid = null, generation = authGeneration) {
  const autoPublish = !publicSignup || !!ownerUid;
  const isCurrent = () => !publicSignup || !ownerUid || generation === authGeneration;
  const include = r => !r.localImport && visibleToCurrentAccount(r) && (!publicSignup || (
    (r.id !== R.recording?.id || R.phase === "idle") &&
    (r.recordingOwnerUID || r.meeting?.ownerUID || null) === ownerUid
  ));
  await publisher.recover({ include, isCurrent, autoPublish, expectedOwnerUID: ownerUid });
  if (!isCurrent()) return;
  const rows = library.list().filter(include);
  for (const r of rows) {
    const finalized = ["complete", "recovered"].includes(r.captureState);
    const publishing = autoPublish && !r.tabCapture && ["uploading", "pending"].includes(r.upload) &&
      finalized && settings.autoUpload && user && C.automaticCloudAllowed(r);
    const cloudTranscript = C.canTranscribeSharedRecording(CLOUD_CONFIG, r) &&
      ((r.upload === "uploaded" && r.playback.mp4) || (publishing && settings.uploadMP4));
    const publish = publishing && publisher.publish(r, { expectedOwnerUID: ownerUid });
    if (r.transcriptStatus === "pending" && finalized && !cloudTranscript) processRecording(r);
    else if (publish && cloudTranscript) publish.then(published => {
      const saved = library.get(r.id);
      if (!published && isCurrent() && saved?.transcriptStatus === "pending" && visibleToCurrentAccount(saved)) processRecording(saved);
    });
  }
  resumeMeetingDelivery();
  if (autoPublish) for (const r of rows.slice(0, 20)) publisher.refreshViews(r, ownerUid).catch(() => {});
}

async function boot() {
  if (!captureSupported()) { $("unsupported").hidden = false; $("start").disabled = true; }
  bindSettings();
  library.addEventListener("change", renderList);
  libraryReady = library.load();
  initAuth();
  await libraryReady;
  fillDevices();
  await authReadyPromise;
  await resumeRecordings();
  if (extensionEntry) enableToolbarCapture();
}

function enableToolbarCapture() {
  const data = document.documentElement.dataset;
  let setupRequested = false;
  // Chrome requires a gesture in the recorder document to open the floating
  // window. Ask before the extension acquires a one-use tab stream.
  document.addEventListener("reel-extension-setup", (event) => {
    if (R.phase !== "idle" || !event.detail || setupRequested) return;
    setupRequested = true;
    event.preventDefault();
    const { camera, mic, tabAudio } = event.detail;
    settings.cameraEnabled = camera;
    settings.audio = tabAudioMode(mic, tabAudio);
    refreshForm();
    const button = $("start");
    button.hidden = false;
    $("recording-heading").textContent = "Record the selected tab";
    $("tab-picker-help").hidden = false;
    $("tab-picker-help").textContent = "Floating controls will open and Chrome will return to the tab you selected.";
    button.addEventListener("click", e => {
      if (!e.isTrusted || toolbarSetup || R.phase !== "idle") return;
      button.disabled = true;
      button.textContent = "Starting…";
      const sounds = countdownSounds(settings.countdownSeconds > 0);
      const bubble = openRecordingBubble(settings.cameraEnabled ? new MediaStream() : null,
        C.BUBBLE_DIAMETER[settings.bubbleSize]).catch(() => null);
      toolbarSetup = { sounds, bubble };
      document.dispatchEvent(new CustomEvent("reel-extension-confirm"));
      setTimeout(() => {
        if (toolbarSetup?.bubble !== bubble) return;
        toolbarSetup = null;
        sounds?.close();
        bubble.then(window => window?.close());
        toast("Tab sharing expired. Start again from the extension.", true);
      }, 10000);
    }, { once: true });
  });
  document.addEventListener("reel-extension-start", (event) => {
    const request = event.detail;
    if (setupRequested && !toolbarSetup) return;
    if (R.phase !== "idle" || !request || typeof request.streamId !== "string" || !request.streamId ||
        typeof request.mic !== "boolean" || typeof request.tabAudio !== "boolean") return;
    event.preventDefault();
    toolbarOptions = toolbarSetup
      ? { mic: $("tab-microphone").checked, tabAudio: $("tab-sound").checked, camera: settings.cameraEnabled }
      : { mic: request.mic, tabAudio: request.tabAudio, camera: false };
    toolbarStopRequested = false;
    void start({ streamId: request.streamId }).catch(async () => {
      releaseDevices();
      if (R.unlock) { R.unlock(); R.unlock = null; }
      if (R.session) await R.session.cancel().catch(() => {});
      R.session = null;
      setPhase("idle");
      reportToolbar("error", "Couldn’t start recording. Check browser storage and try again.");
    });
  });
  document.addEventListener("reel-extension-stop", (event) => {
    if (R.phase === "recording" || R.phase === "paused") {
      event.preventDefault();
      void stop();
    } else if (R.phase === "preparing" || R.phase === "countdown") {
      event.preventDefault();
      toolbarStopRequested = true;
      R.cancelCountdown = true;
    }
  });
  document.addEventListener("reel-extension-set-paused", (event) => {
    const paused = event.detail;
    if (!R.session || typeof paused !== "boolean") return;
    if (paused ? R.phase !== "recording" : R.phase !== "paused" || R.drawingBusy || annotations.isOpen) return;
    event.preventDefault();
    void pauseResume();
  });
  $("start").hidden = true;
  data.reelExtensionReady = "1";
}
function updateRecordingKind() {
  const meeting = isMeeting();
  const tab = tabEntry;
  $("ordinary-settings").hidden = meeting;
  $("meeting-setup").hidden = !meeting;
  $("mode-setting").hidden = tab;
  $("tab-intro").hidden = !tab;
  $("tab-picker-help").hidden = !tab || extensionEntry;
  $("tab-library-toggle").hidden = !tab;
  $("recording-heading").textContent = meeting ? "Record a meeting" : tab ? "Record one tab" : "New recording";
  $("recording-settings").querySelector("summary").textContent = tab ? "Settings" : "Recording settings";
  $("safari-tab-help").hidden = !tab || !/^Mac/.test(navigator.platform) || navigator.maxTouchPoints > 1;
  for (const id of ["upload-mp4-setting", "import-video"]) $(id).hidden = tab;
  $("recorder-home").href = tab ? "#setup" : recorderHome;
  if (auth) $("sign-in").hidden = tab || !!user;
  const previous = $("previous-browser-recordings");
  previous.hidden = (meeting && location.hash !== "#local-recordings") || !organization || new URL(organization.webBase).origin === location.origin;
  if (!previous.hidden) {
    const recoveryPath = document.querySelector('meta[name="reel-legacy-capture-url"]')?.content === "/record-local"
      ? "/record-local" : "/record";
    const recoveryURL = new URL(recoveryPath, organization.webBase);
    recoveryURL.hash = "local-recordings";
    previous.href = recoveryURL.href;
  }
  $("last").hidden = meeting || dismissedReceipt || (!receiptRecording && !$("last-link").textContent);
  if (meeting) loadDeliveryInvites();
}

function showTabLibrary(open) {
  $("local-recordings").hidden = !open;
  const toggle = $("tab-library-toggle");
  toggle.textContent = open ? "Hide saved recordings" : "Saved recordings";
  toggle.setAttribute("aria-expanded", String(open));
}

if (tabEntry) {
  $("audio").closest("label").hidden = true;
  $("tab-audio-controls").hidden = false;
  const more = document.createElement("details");
  more.className = "tab-live-more";
  const summary = document.createElement("summary");
  summary.textContent = "•••";
  summary.setAttribute("aria-label", "More recording controls");
  summary.title = "More recording controls";
  const actions = document.createElement("div");
  actions.append($("draw"), $("restart"), $("cancel"));
  more.append(summary, actions);
  $("stop").after(more);
  const options = $("recording-settings");
  const devices = document.createElement("div");
  devices.className = "grid";
  for (const id of ["camera", "mic", "transcription-language"]) devices.append($(id).closest("label"));
  options.querySelector("summary").after(document.querySelector(".recorder-preview"), devices);
  options.append($("tab-intro"));
  showTabLibrary(location.hash === "#local-recordings");
  $("tab-library-toggle").addEventListener("click", () => {
    showTabLibrary($("local-recordings").hidden);
    if (!$("local-recordings").hidden) $("local-recordings").scrollIntoView({ block: "nearest" });
  });
}
$("recording-kind").addEventListener("change", () => {
  preview.stop();
  updateRecordingKind();
  refreshForm();
});
window.addEventListener("beforeunload", (e) => {
  if (R.phase === "recording" || R.phase === "paused" || R.phase === "finishing" || publisher.uploads.size || transcriptionJobs.size) { e.preventDefault(); e.returnValue = ""; }
});
if (!tabEntry && !publicSignup && meetingEntry) $("recording-kind").value = "meeting";
updateRecordingKind();
boot();
console.info(APP, EMU ? "(emulators)" : "");

let meetingCalendar;
function openMeetingEntry() {
  const fragmentRequest = /(?:^#|&)(?:meeting-request|calendar-meeting)=/.test(location.hash);
  if (tabEntry || publicSignup) {
    if (fragmentRequest) history.replaceState(history.state, "", location.pathname + location.search);
    return;
  }
  if (!fragmentRequest && !meetingEntry) return;
  if (meetingCalendar) return;
  $("recording-kind-label").hidden = notetakerCapture;
  meetingCalendar = mountMeetingCalendar({
    container: $("meeting-calendar-panel"), session: () => session.session(),
    onSelectionChange: () => { if ($("recording-kind").value === "meeting") loadDeliveryInvites(); },
  });
}
window.addEventListener("hashchange", openMeetingEntry);
openMeetingEntry();
