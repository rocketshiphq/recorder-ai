import { mountPlayback } from "./meeting-player.js?v=20261229-corrections";
import { canRequestLiveNotetaker, captureAlert, meetingStatus, mountMeetingCalendar, recoveryAction, recoveryExplanation, relayMeetingSchedule, stopExplanation } from "./meeting-calendar.js?v=20261229-turns";
import * as firebase from "./reel/firebase.js?v=20261217-inline-startup";
import * as org from "./organization.js?v=20261202-notetaker-entry";
import { downloadURL, File, viewerURL } from "./reel/core.js?v=20261105-parity2";
import { clearTeamSignOut, recentTeamSignOut, recordTeamSignOut, teamWorkspaceHash } from "./reel/notetaker-workspace.js?v=2";

import { displayedSharedTitle, resolveTitleRoom, saveSharedTitle, editSharedTitle, closeSharedTitleEditor } from "./reel/shared-title.js?v=20261105-parity2";

// Older team Hosting deployments expose the same verified Google identity but
// predate the public-signup helpers. Keep the library compatible during rollout.
const { loadAuth, sessionSnapshot, FB_CDN, CLOUD_CONFIG, EMU } = firebase;
const { organization, organizationStorageKey } = org;
// Deployments can point the desktop download buttons at their own release page.
for (const [selector, url] of [["a[data-recorder-download]", organization?.recorderDownloadURL],
  ["a[data-notetaker-download]", organization?.notetakerDownloadURL]]) {
  if (url) for (const link of document.querySelectorAll(selector)) link.href = url;
}
const meetingCaptureURL = org.meetingCaptureURL ?? (suffix => organization.webBase + "/record" + suffix);
const teamNotetakerURL = org.teamNotetakerURL ?? ((_search, hash) => organization.webBase + "/notetaker-meetings" + hash);
const publicSignup = org.publicSignup ?? false;
const googleAccountLabel = firebase.googleAccountLabel ?? `your ${organization?.allowedEmailDomain || "work"} Google account`;
const googleSignInProvider = firebase.googleSignInProvider ?? (am => {
  const provider = new am.GoogleAuthProvider();
  provider.setCustomParameters({ hd: organization.allowedEmailDomain, prompt: "select_account" });
  return provider;
});
const observeReelAccount = firebase.observeReelAccount ?? ((am, auth, receive) => am.onAuthStateChanged(auth, candidate =>
  receive(candidate?.emailVerified && firebase.isOrganizationEmail(candidate.email) ? candidate : null, candidate)));

const el = (id) => document.getElementById(id);
const platform = navigator.platform || navigator.userAgentData?.platform || "";
const isMac = /^(Mac|Darwin)/i.test(platform) && navigator.maxTouchPoints <= 1;
const isWindows = /^Win/i.test(platform);
const recorderDownload = document.querySelector("a[data-recorder-download]");
if (recorderDownload) recorderDownload.textContent = isMac ? "Download Recorder AI for Mac" : isWindows ? "Download Recorder AI for Windows" : "Recorder AI for Desktop";
for (const link of document.querySelectorAll("[data-mac-app]")) link.hidden = !isMac;
const desktopAction = document.querySelector(".record-menu [data-mac-app]");
if (isWindows && desktopAction && recorderDownload) {
  desktopAction.href = recorderDownload.href;
  desktopAction.textContent = "Get Recorder AI for Windows";
  desktopAction.hidden = false;
}
const windowsHistory = el("windows-local-history");
if (windowsHistory) windowsHistory.hidden = !isWindows;
const status = el("status");
let auth, am, fs, db, currentUser, entries = [], meetings = [], meetingShareIDs = new Set(), loading = true, meetingLoading = false, loadError = "", meetingError = "", loadNumber = 0, meetingLoadNumber = 0, stopListening = () => {};
let preferences = new Map(), folders = [], recordingPreferencesReady = false, organizationReady = false, organizationError = "", organizationMessage = "", creatingFolder = false, accountNumber = 0;
let rejectedAccount = false;
let signingOut = false;
const pendingOrganization = new Set();
const openManagement = new Set();
let participantMeetings = [], participantLoading = false, participantFirstPageReady = false, participantError = "", participantLoadNumber = 0, participantOptionsLoadNumber = 0;
let note = null, noteLoading = false, noteError = "", noteLoadNumber = 0;
let calendar = null;
let upcomingEvents = [], upcomingLoading = false, upcomingLoaded = false, upcomingLoadNumber = 0, showAllUpcoming = false, noteTab = "Summary";
let pastRange = "any", pastPerson = "", noteSearch = "", pastSource = "all", pastFolder = "", noteFolders = [], namingFolder = false, renamingFolder = false;
let editingSummary = false, sharingOpen = false, workspaceBusy = false, taskFilter = "open";
let transcriptHits = new Map(), transcriptQuery = "", transcriptTimer = null, transcriptSearchNumber = 0, askState = { question: "", answer: null, citations: [], busy: false, error: "", scope: null };
let rewriteBusy = false, invitationNote = "";
let sharedFolders = [], namingShared = false, savedPrompts = { mine: [], team: [] }, savingPrompt = false, connectState = { tokens: [], endpoint: "", created: null, loaded: false };
const DELIVERY_API = organization?.deliveryServiceURL + "/delivery/meetings";
const MEETINGS_API = organization?.meetingServiceURL + "/meetings";
if (organization && !publicSignup) {
  for (const origin of new Set([organization.deliveryServiceURL, organization.meetingServiceURL])) {
    if (!origin) continue;
    const link = document.createElement("link"); link.rel = "preconnect"; link.href = origin; link.crossOrigin = "anonymous";
    document.head.append(link);
  }
}
const validUser = (u) => !!u;
const shareURL = (id) => viewerURL(id, organization);
function message(text, error = false) { status.textContent = text; status.classList.toggle("error", error); status.hidden = !text; }
function duration(seconds) { const value = Number(seconds); const t = Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0; return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; }
function createdMillis(r) {
  try {
    const value = r.createdAt?.toMillis?.();
    return Number.isFinite(value) ? value : 0;
  } catch { return 0; }
}
function ownerInitials(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[words.length - 1][0] : (words[0] || "?").slice(0, 2)).toLocaleUpperCase();
}
// Discard previews written by older versions. A signed-in account alone does
// not establish that its previous recording titles are still accessible.
function clearPreview(uid) {
  try { sessionStorage.removeItem(organizationStorageKey("library-preview:" + uid)); } catch { /* storage disabled */ }
}
function markReady(name) {
  if (!performance.getEntriesByName(name, "mark").length) performance.mark(name);
}
// One shell serves two products. Recorder AI holds screen recordings; Reel
// Notetaker holds meetings, notes and the meeting calendar. Each shows only its
// own navigation. notetaker-meetings.html is always Notetaker. Where a host
// proxies only the library page (a branded workspace), meeting links switch this
// page to Notetaker in place, so the existing sign-in keeps working.
const fixedNotetaker = document.documentElement.dataset.product === "notetaker";
const sameOrigin = (a, b) => { try { return new URL(a).origin === new URL(b).origin; } catch { return false; } };
// A host that serves each product at its own address names both in the page:
// <meta name="reel-recorder-url" content="/recorder"> and reel-notetaker-url.
const hostPage = name => {
  const path = document.querySelector(`meta[name="${name}"]`)?.content || "";
  return /^\/[A-Za-z0-9][A-Za-z0-9/_-]*$/.test(path) ? location.origin + path : null;
};
const hostRecorder = hostPage("reel-recorder-url"), hostNotetaker = hostPage("reel-notetaker-url");
const screenCapture = hostPage("reel-capture-url");
if (screenCapture && hostRecorder && screenCapture.startsWith(hostRecorder + "/")) {
  for (const link of document.querySelectorAll(".record-menu [data-recorder]")) {
    link.href = link.dataset.recorder === "?mode=meeting" ? meetingCaptureURL() : screenCapture;
  }
}
const hostNotetakerSignIn = document.querySelector('meta[name="reel-notetaker-sign-in-url"]')?.content;
const hostPages = !!(hostRecorder && hostNotetaker);
const proxied = !hostPages && !fixedNotetaker && !!organization && sameOrigin(location.href, organization.notesBaseURL) && !sameOrigin(location.href, organization.webBase);
// The branded sign-in page returns to the workspace without its query string.
const pendingShareKey = organizationStorageKey("pending-recording");
if (fixedNotetaker && hostNotetakerSignIn) {
  try {
    const pending = JSON.parse(sessionStorage.getItem(pendingShareKey));
    sessionStorage.removeItem(pendingShareKey);
    if (!location.search && !location.hash && pending?.expires > Date.now() && /^\?(?:clip|sharedMeeting)=[a-f0-9]{64}$/.test(pending.query)) {
      history.replaceState(null, "", location.pathname + pending.query);
    }
  } catch { /* Session storage may be unavailable. */ }
}
const shareQuery = new URLSearchParams(location.search);
const sharedMeeting = shareQuery.get("sharedMeeting");
const sharedClip = shareQuery.get("clip");
const sharedRecording = !!(sharedMeeting || sharedClip) && !location.hash;
const meetingHash = () => /^#(?:meetings(?:\/.*)?|tasks|connect|calendar|calendar-meeting=.*|calendar-recovery=.*|meeting-request=.*)$/.test(location.hash);
let notetaker = fixedNotetaker || (proxied && (meetingHash() || sharedRecording));
// Recorder already preloads this SDK. Evaluate it alongside authentication,
// but do not open a database or start any reads before the account is verified.
const recordingSDK = notetaker ? null : import(FB_CDN + "firebase-firestore.js").catch(() => null);
// Where the library is served from another origin, open Notetaker there too so
// people sign in once for both products.
if (fixedNotetaker && !hostPages && organization?.notesBaseURL && organization.webBase && !publicSignup
    && !sameOrigin(organization.webBase, organization.notesBaseURL) && !sameOrigin(location.href, organization.notesBaseURL)) {
  location.replace(teamNotetakerURL(location.search, location.hash));
}
const productName = () => notetaker ? "Notetaker AI" : "Recorder AI";
const notetakerURL = (hash = "") => hostPages ? hostNotetaker + hash
  : !organization ? "/notetaker-meetings" + hash
  : publicSignup ? organization.webBase + "/notetaker"
  : proxied ? organization.notesBaseURL + (hash || "#meetings") : teamNotetakerURL("", hash);
const recorderURL = () => hostPages ? hostRecorder : !organization ? "/library" : organization.notesBaseURL + (proxied ? "#library" : "");
function showProduct() {
  notetaker = fixedNotetaker || (proxied && (meetingHash() || sharedRecording));
  document.documentElement.dataset.product = notetaker ? "notetaker" : "recorder";
  const brand = document.querySelector(".brand");
  brand.lastChild.textContent = " " + productName();
  brand.href = notetaker ? notetakerURL() : recorderURL();
  document.querySelector(".library-label").textContent = notetaker ? "MEETINGS" : "LIBRARY";
  document.querySelector(".workspace small").textContent = notetaker ? "Meeting notes" : "Personal library";
  document.querySelector(".breadcrumb").firstChild.textContent = notetaker ? "Notetaker " : "Library ";
  document.querySelector(".personal-library strong").textContent = notetaker ? "Your meetings" : "Personal library";
  document.querySelector(".personal-library small").textContent = notetaker ? "Private to you and attendees" : "Private to you";
  const other = el("other-product");
  other.href = notetaker ? recorderURL() : notetakerURL();
  other.firstChild.textContent = notetaker ? "Recorder AI " : "Notetaker AI ";
  other.querySelector("small").textContent = notetaker ? "Screen recordings and share links" : "Meetings, notes and calendar";
}
const isCalendar = () => location.hash === "#calendar" || (notetaker && /^#(?:calendar-meeting|calendar-recovery|meeting-request)=/.test(location.hash));
const selectedNote = () => /^#meetings\/(reel_[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.exec(location.hash)?.[1] || null;
const isTasks = () => notetaker && location.hash === "#tasks";
const isConnect = () => notetaker && location.hash === "#connect";
const isMeetings = () => location.hash === "#meetings" || !!selectedNote() || (notetaker && !isCalendar());
const isArchived = () => location.hash === "#archive";
const isPinned = () => location.hash === "#pinned";
const selectedFolder = () => /^#folder=([a-zA-Z0-9_-]{1,80})$/.exec(location.hash)?.[1] || null;
const preferenceFor = (id) => preferences.get(id) || { pinned: false, archived: false, folderId: null };
function libraryURL(hash) {
  const url = new URL(location.href);
  url.searchParams.delete("sharedMeeting");
  url.searchParams.delete("clip");
  url.hash = fixedNotetaker && hash === "meetings" ? "" : hash;
  return url.href;
}
function organizationStatus() {
  const text = organizationError || organizationMessage;
  el("organization-status").textContent = text;
  el("organization-status").hidden = !text || isMeetings() || isCalendar();
  el("organization-status").classList.toggle("error", !!organizationError);
}
function renderFolders() {
  const nav = el("folder-nav"); nav.replaceChildren();
  for (const folder of folders) {
    const link = document.createElement("a"); link.className = "nav-link folder-link";
    link.href = libraryURL(`folder=${folder.id}`); link.textContent = folder.name;
    if (selectedFolder() === folder.id) { link.classList.add("active"); link.setAttribute("aria-current", "page"); }
    nav.append(link);
  }
  el("folder-section").hidden = notetaker || !validUser(currentUser);
  el("new-folder").disabled = !organizationReady || creatingFolder;
}
async function savePreference(id, patch) {
  if (!validUser(currentUser) || !organizationReady || pendingOrganization.has(id)) return;
  const uid = currentUser.uid, generation = accountNumber;
  pendingOrganization.add(id); organizationError = ""; organizationMessage = "Saving library organization…"; render();
  try {
    const ref = fs.doc(db, "users", uid, "libraryPreferences", id);
    await fs.runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(ref);
      transaction.set(ref, { pinned: false, archived: false, folderId: null, ...(snapshot.exists() ? snapshot.data() : {}), ...patch, updatedAt: fs.serverTimestamp() });
    });
    if (currentUser?.uid !== uid || generation !== accountNumber) return;
    organizationMessage = patch.archived === true ? "Archived in your library. Existing share links still work." : "Library organization saved.";
  } catch {
    if (currentUser?.uid !== uid || generation !== accountNumber) return;
    organizationError = "Couldn't save library organization. Check your connection and try again.";
  } finally {
    if (currentUser?.uid === uid && generation === accountNumber) { pendingOrganization.delete(id); render(); }
  }
}
function setLoading(value) {
  loading = value;
  el("loading-grid").hidden = !value || notetaker || isCalendar();
  el("recordings").setAttribute("aria-busy", String(value));
}
function updateView() {
  const wasNotetaker = notetaker;
  if (fixedNotetaker && location.hash === "#meetings") history.replaceState(null, "", libraryURL("meetings"));
  showProduct();
  openManagement.clear();
  const meetingsView = isMeetings();
  const calendarView = isCalendar();
  if (notetaker ? publicSignup : meetingsView || calendarView) {
    // Meetings live in Notetaker AI. Old links into the Recorder library keep working.
    location.replace(notetakerURL(publicSignup ? "" : location.hash));
    return;
  }
  const folder = folders.find((f) => f.id === selectedFolder());
  const title = calendarView ? "Meeting calendar" : isTasks() ? "Tasks" : isConnect() ? "Connect an AI assistant" : meetingsView ? "Meetings" : isArchived() ? "Archive" : isPinned() ? "Pinned recordings" : selectedFolder() ? folder?.name || "Folder" : "Screen recordings";
  el("view-title").textContent = title;
  el("view-description").hidden = !isArchived();
  el("view-description").textContent = isArchived() ? "Archived recordings are hidden from your other library views. Existing share links still work." : "Videos opened from this library on this browser.";
  el("meeting-description").hidden = !meetingsView;
  el("recordings").setAttribute("aria-label", meetingsView ? "Meetings" : "Screen recordings");
  document.querySelector(".record-options").hidden = meetingsView || calendarView;
  el("meeting-actions").hidden = !notetaker;
  el("library-footnote").hidden = meetingsView || calendarView;
  el("meeting-calendar-panel").hidden = !calendarView || !validUser(currentUser);
  el("loading-grid").hidden = !loading || notetaker || calendarView;
  el("recordings").hidden = calendarView;
  document.querySelector(".toolbar").hidden = calendarView;
  document.querySelector(".search").hidden = calendarView;
  if (calendar && (!calendarView || location.hash.startsWith("#meeting-request="))) {
    calendar.dispose(); calendar = null;
  }
  if (calendarView && validUser(currentUser) && !calendar) loadCalendar();
  else if (calendarView && calendar) calendar.refresh();
  if (wasNotetaker && !notetaker && validUser(currentUser)) { refresh(); loadMeetings(); }
  el("search").placeholder = meetingsView ? "Search meetings" : "Search recordings";
  document.title = title === "Screen recordings" ? productName() : `${title} · ${productName()}`;
  for (const [id, selected] of [["nav-library", !meetingsView && !calendarView && !isPinned() && !isArchived() && !selectedFolder()], ["nav-meetings", meetingsView && !isTasks() && !isConnect()], ["nav-tasks", isTasks()], ["nav-connect", isConnect()], ["nav-calendar", calendarView], ["nav-pinned", isPinned()], ["nav-archive", isArchived()]]) {
    // Use a fragment when returning from another tab so the browser keeps the active session.
    el(id).href = fixedNotetaker && id === "nav-meetings" ? new URL("#meetings", location.href).href : libraryURL(id.slice(4));
    el(id).classList.toggle("active", selected);
    if (selected) el(id).setAttribute("aria-current", "page"); else el(id).removeAttribute("aria-current");
  }
  el("video-tab").textContent = title;
  const tabURL = new URL(location.href);
  el("video-tab").href = tabURL.href;
  el("sort").value = "newest";
  ++noteLoadNumber; note = null; noteLoading = false; noteError = "";
  renderFolders();
  render();
  if (meetingsView && validUser(currentUser)) {
    if (sharedRecording) openSharedRecording();
    else if (selectedNote()) loadNote();
    else { loadMeetings(); loadParticipantMeetings(); loadUpcoming(); }
  }
}
function loadCalendar() {
  const panel = el("meeting-calendar-panel"), generation = accountNumber;
  if (!document.getElementById("calendar-style") && fixedNotetaker) {
    const css = document.createElement("link");
    css.id = "calendar-style"; css.rel = "stylesheet";
    css.href = new URL("./meeting-calendar.css?v=20261210-brand", import.meta.url);
    document.head.append(css);
  }
  try {
    calendar = mountMeetingCalendar({ container: panel, compact: notetaker, session: async () => {
      const snapshot = sessionSnapshot(currentUser);
      return snapshot && { ...snapshot, isCurrent: () => currentUser?.uid === snapshot.uid && accountNumber === generation && auth.currentUser?.uid === snapshot.uid };
    }});
  } catch {
    panel.textContent = "Couldn't load the calendar. Reload this page to try again.";
  }
}
function relativeDate(millis) {
  if (!millis) return "Date unavailable";
  const seconds = Math.max(0, (Date.now() - millis) / 1000);
  if (seconds < 60) return "Just now";
  const formatter = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  for (const [unit, size] of [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]]) {
    if (seconds >= size) return formatter.format(-Math.floor(seconds / size), unit);
  }
}
const dialog = el("player-dialog");
let activeRecording = null, activeTrigger = null, playerOrigin = null;
function closePlayer() { if (dialog.open) dialog.close(); }
function playRecording(r, trigger) {
  activeRecording = r.id; activeTrigger = trigger;
  el("player-title").textContent = r.title;
  el("player-open").href = shareURL(r.id);
  const playerBase = organization.protectedShareUnlock === true ? organization.viewerBase : organization.webBase;
  const url = hostPage("reel-share-base") && !EMU ? new URL(shareURL(r.id))
    : new URL(`/v/${r.id}`, EMU ? location.origin : playerBase);
  url.searchParams.set("embed", "1"); url.searchParams.set("autoplay", "1");
  if (EMU) url.searchParams.set("emulator", "1");
  playerOrigin = url.origin;
  const frame = document.createElement("iframe");
  frame.title = `Play ${r.title}`; frame.src = url.href;
  // Overlap the public lookup with iframe navigation. Only the selected
  // same-origin frame can consume this click's responses, once each.
  if (url.origin === location.origin) {
    const requests = new Map();
    frame.recordingRequests = requests;
    const start = file => {
      const href = downloadURL(r.id, file, null, CLOUD_CONFIG);
      const request = fetch(href + "&t=" + Date.now(), { cache: "no-store", priority: "high" })
        .then(async response => response.ok ? await response.json() : null).catch(() => null);
      requests.set(href, request);
      return request;
    };
    start(File.meta).then(meta => {
      if (frame.isConnected && meta?.status === "ready" && meta.locked === false && meta.transcriptStatus === "ready") {
        start(File.transcriptJSON);
      }
    });
  }
  frame.allow = "autoplay; fullscreen; picture-in-picture"; frame.allowFullscreen = true;
  el("inline-player").replaceChildren(frame);
  dialog.showModal();
}
el("close-player").addEventListener("click", closePlayer);
dialog.addEventListener("close", () => {
  // Removing the browsing context stops playback and releases media/network resources.
  el("inline-player").replaceChildren();
  const trigger = activeTrigger?.isConnected ? activeTrigger
    : Array.from(document.querySelectorAll(".recording")).find((card) => card.dataset.recordingId === activeRecording)?.querySelector(".thumbnail-button");
  (trigger || el("search")).focus();
  activeRecording = null; activeTrigger = null; playerOrigin = null;
});
window.addEventListener("message", (event) => {
  const frame = el("inline-player").querySelector("iframe");
  if (dialog.open && event.source === frame?.contentWindow && event.origin === playerOrigin && event.data?.type === "reel-close-player") closePlayer();
});

function render() {
  organizationStatus();
  if (isCalendar() && validUser(currentUser)) { message(""); return; }
  if (notetaker && loading && !currentUser) return;
  if (!loading && !validUser(currentUser)) {
    const subject = isCalendar() ? "meeting calendar" : isTasks() ? "meeting action items" : isConnect() ? "AI assistant connections" : isMeetings() ? "meeting notes" : "uploaded recordings";
    const accessMessage = rejectedAccount
      ? `Use ${googleAccountLabel} to see your ${subject}. Sign out to choose another account.`
      : isCalendar() ? "Sign in to connect your calendar and choose which meetings to join."
      : isConnect() ? "Sign in to connect your AI assistant to your meeting notes."
      : isTasks() ? "Sign in to see action items from your meetings."
      : isMeetings() ? "Sign in to see your meeting notes."
        : "Sign in to see your uploaded recordings. Recordings saved on this device are available where you recorded them.";
    message(loadError || accessMessage, !!loadError);
    if (!loadError && !rejectedAccount && isMeetings() && !isTasks() && !isConnect()) {
      const local = document.createElement("a");
      local.href = meetingCaptureURL("#local-recordings");
      local.textContent = "Open recordings saved in this browser";
      status.append(" ", local);
    }
    return;
  }
  if (isMeetings()) return renderMeetings();
  const list = el("recordings");
  list.classList.remove("nt-home");
  document.documentElement.removeAttribute("data-note");
  list.replaceChildren();
  const term = el("search").value.trim().toLocaleLowerCase();
  const folderID = selectedFolder();
  if (folderID) {
    const title = folders.find((f) => f.id === folderID)?.name || "Folder";
    el("view-title").textContent = title; el("video-tab").textContent = title; document.title = `${title} · ${productName()}`;
  }
  const screenEntries = recordingPreferencesReady ? entries.map((r) => ({ ...r, title: displayedSharedTitle(preferenceFor(r.id).titleOverride, r.title) })).filter((r) => !meetingShareIDs.has(r.id) && preferenceFor(r.id).archived === isArchived()) : [];
  el("loading-grid").hidden = !loading;
  const available = screenEntries.filter((r) => (!isPinned() || preferenceFor(r.id).pinned) && (!folderID || preferenceFor(r.id).folderId === folderID));
  const filtered = available.filter((r) => r.title.toLocaleLowerCase().includes(term));
  const sort = el("sort").value;
  const ordered = [...filtered].sort((a, b) => {
    let order = 0;
    if (sort === "title") order = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    else order = sort === "oldest" ? createdMillis(a) - createdMillis(b) : createdMillis(b) - createdMillis(a);
    return order || String(a.id).localeCompare(String(b.id));
  });
  const count = el("result-count");
  const label = available.length === 1 ? "video" : "videos";
  count.textContent = loadError || (!recordingPreferencesReady && organizationError) ? "Unavailable" : loading || !recordingPreferencesReady ? "Loading…" : term ? `${ordered.length} of ${available.length} ${label}` : `${available.length} ${label}`;
  for (const r of ordered) {
    const row = document.createElement("article"); row.className = "recording"; row.dataset.recordingId = r.id;
    const thumbnail = document.createElement("button"); thumbnail.className = "thumbnail-button"; thumbnail.type = "button";
    thumbnail.setAttribute("aria-label", `Play ${r.title}`);
    const placeholder = document.createElement("span"); placeholder.className = "thumbnail-placeholder";
    const placeholderIcon = document.createElement("span"); placeholderIcon.className = "placeholder-icon"; placeholderIcon.textContent = "▣"; placeholderIcon.setAttribute("aria-hidden", "true");
    const placeholderText = document.createElement("span"); placeholderText.textContent = "Preview unavailable";
    placeholder.append(placeholderIcon, placeholderText);
    const image = document.createElement("img"); image.className = "thumbnail-image";
    image.alt = ""; image.loading = list.childElementCount < 4 ? "eager" : "lazy"; image.decoding = "async";
    // Only the public thumbnail location is used. Protected files stay behind their
    // password-derived path; a missing/expired public preview simply falls back.
    image.addEventListener("load", () => { thumbnail.classList.add("has-preview"); });
    image.addEventListener("error", () => { image.remove(); thumbnail.classList.remove("has-preview"); });
    image.src = downloadURL(r.id, File.thumbnail, null, CLOUD_CONFIG);
    const play = document.createElement("span"); play.className = "play-badge"; play.textContent = "▶"; play.setAttribute("aria-hidden", "true");
    const length = document.createElement("span"); length.className = "duration"; length.textContent = duration(r.durationSeconds);
    thumbnail.append(placeholder, image, play, length);
    thumbnail.addEventListener("click", () => playRecording(r, thumbnail));
    const info = document.createElement("div"); info.className = "recording-info";
    const h = document.createElement("h2"); const title = document.createElement("button");
    title.type = "button"; title.className = "title-button"; title.textContent = r.title;
    title.addEventListener("click", () => playRecording(r, title)); h.append(title);
    const details = document.createElement("p"); details.className = "recording-state";
    const millis = createdMillis(r);
    const date = millis ? new Date(millis) : null;
    details.textContent = r.status !== "ready" ? r.status : "";
    details.hidden = !details.textContent;
    const owner = String(currentUser?.displayName || currentUser?.email || "Reel user").trim();
    const ownerRow = document.createElement("p"); ownerRow.className = "recording-owner";
    const initials = document.createElement("span"); initials.className = "owner-initials"; initials.setAttribute("aria-hidden", "true"); initials.textContent = ownerInitials(owner);
    const ownerName = document.createElement("span"); ownerName.textContent = owner;
    const ownerDetails = document.createElement("span"); ownerDetails.className = "owner-details";
    const age = document.createElement("time"); age.textContent = relativeDate(millis);
    if (date && !Number.isNaN(date.getTime())) { age.dateTime = date.toISOString(); age.title = date.toLocaleString(); }
    ownerDetails.append(ownerName, age);
    ownerRow.append(initials, ownerDetails);
    info.append(ownerRow, h, details);
    const preference = preferenceFor(r.id);
    if (preference.pinned) { const badge = document.createElement("p"); badge.className = "pinned-label"; badge.textContent = "Pinned"; info.append(badge); }
    const actions = document.createElement("div"); actions.className = "recording-actions";
    const open = document.createElement("a"); open.href = shareURL(r.id); open.className = "button secondary"; open.textContent = "Open full page";
    const copy = document.createElement("button"); copy.textContent = "Copy link"; copy.type = "button";
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(shareURL(r.id)); copy.textContent = "Copied"; setTimeout(() => { copy.textContent = "Copy link"; }, 1800); }
      catch { message("Couldn't copy the link. Open the recording and copy its address from your browser.", true); }
    });
    actions.append(open, copy);
    const manage = document.createElement("details"); manage.className = "recording-manage"; manage.hidden = !organizationReady;
    const manageSummary = document.createElement("summary"); manageSummary.textContent = "⋯";
    manageSummary.setAttribute("aria-label", `Manage recording: ${r.title}`); manageSummary.title = "Manage recording";
    manage.open = openManagement.has(r.id);
    manage.addEventListener("toggle", () => manage.open ? openManagement.add(r.id) : openManagement.delete(r.id));
    const pin = document.createElement("button"); pin.type = "button"; pin.textContent = preference.pinned ? "Unpin" : "Pin";
    pin.setAttribute("aria-pressed", String(preference.pinned)); pin.disabled = pendingOrganization.has(r.id);
    pin.addEventListener("click", () => savePreference(r.id, { pinned: !preference.pinned }));
    const archive = document.createElement("button"); archive.type = "button"; archive.textContent = preference.archived ? "Restore" : "Archive";
    archive.title = preference.archived ? "Restore to your library" : "Hide from library views; existing share links still work";
    archive.disabled = pendingOrganization.has(r.id); archive.addEventListener("click", () => savePreference(r.id, { archived: !preference.archived }));
    const archiveHint = document.createElement("p"); archiveHint.className = "archive-hint";
    archiveHint.textContent = "Archiving hides this recording from library views. Existing share links still work.";
    const folderLabel = document.createElement("label"); folderLabel.className = "move-folder";
    const labelText = document.createElement("span"); labelText.className = "visually-hidden"; labelText.textContent = `Folder for ${r.title}`;
    const move = document.createElement("select"); const unfiled = document.createElement("option"); unfiled.value = ""; unfiled.textContent = "No folder"; move.append(unfiled);
    for (const folder of folders) { const option = document.createElement("option"); option.value = folder.id; option.textContent = folder.name; move.append(option); }
    move.value = preference.folderId || ""; move.disabled = pendingOrganization.has(r.id);
    move.addEventListener("change", () => savePreference(r.id, { folderId: move.value || null }));
    folderLabel.append(labelText, move);
    const organize = document.createElement("div"); organize.className = "recording-organization";
    const rename = document.createElement("button"); rename.type = "button"; rename.textContent = "Rename shared title"; rename.disabled = pendingOrganization.has(r.id);
    rename.addEventListener("click", () => {
      const uid = currentUser?.uid, generation = accountNumber;
      const isCurrent = () => validUser(currentUser) && currentUser.uid === uid && generation === accountNumber && auth.currentUser?.uid === uid;
      if (!isCurrent()) return;
      editSharedTitle({ title: r.title, askPassword: true, save: async (title, password) => {
        const room = await resolveTitleRoom(r.id, password, CLOUD_CONFIG, () => {
          if (!isCurrent()) throw new Error("Your account changed. Reopen Rename shared title to try again.");
          return auth.currentUser.getIdToken();
        });
        if (!isCurrent()) throw new Error("Your account changed. Reopen Rename shared title to try again.");
        await saveSharedTitle({ fs, db, id: r.id, room, uid, title, isCurrent });
        organizationMessage = "Shared title saved. The original recording’s title stays on its device."; organizationStatus();
      } });
    });
    organize.append(rename, pin, archive, archiveHint, folderLabel);
    manage.append(manageSummary, organize); actions.append(manage);
    row.append(thumbnail, info, actions); list.append(row);
  }
  if (!loading && recordingPreferencesReady && !loadError && !organizationError) markReady("reel:recordings-ready");
  if (loadError) message(loadError, true);
  else if (validUser(currentUser) && !recordingPreferencesReady) message(organizationError ? "Library organization is unavailable. Click Refresh to try again." : "Loading library organization…", !!organizationError);
  else if (validUser(currentUser) && !loading) message(!entries.length ? "No uploaded recordings yet. Choose New video to start recording." : !available.length && isArchived() ? "No archived recordings. Archiving organizes your library and does not revoke share links." : !available.length && isPinned() ? "Pin a recording to find it here." : !available.length && folderID ? "No recordings in this folder. Move a recording here from its folder menu." : !filtered.length ? "No recordings match your search." : "");
}
// ---- Notetaker AI: coming up, past meetings by day, and the note reader ----
const node = (tag, className, text) => { const n = document.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
const timeOf = (date) => date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
function dayLabel(date) {
  const today = new Date(), other = new Date(today);
  if (sameDay(date, today)) return "Today";
  other.setDate(today.getDate() - 1); if (sameDay(date, other)) return "Yesterday";
  other.setDate(today.getDate() + 1); if (sameDay(date, other)) return "Tomorrow";
  return date.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short", ...(date.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) });
}
function lengthLabel(seconds) {
  const minutes = Math.round((Number(seconds) || 0) / 60);
  return minutes < 1 ? "under a minute" : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
const personName = (value) => String(value || "").split("@")[0].split(/[._-]+/).filter(Boolean).map((part) => part[0].toLocaleUpperCase() + part.slice(1)).join(" ") || "Guest";
function peopleChips(list, limit = 4) {
  const people = [...new Set((Array.isArray(list) ? list : []).filter((value) => typeof value === "string" && value))];
  const group = node("div", "nt-people");
  for (const person of people.slice(0, limit)) { const chip = node("span", "nt-avatar", ownerInitials(personName(person))); chip.title = person; group.append(chip); }
  if (people.length > limit) group.append(node("span", "nt-avatar nt-more", `+${people.length - limit}`));
  return group;
}
// Summaries are plain text in two shapes: section headings on their own line
// ("Outcome", "Key points", "Action items") with "•" bullets, or "Topic: what
// was said" paragraphs followed by an "Action items" list.
function summaryBlocks(text) {
  const blocks = []; let todo = false;
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim(); if (!line) continue;
    const bullet = /^[-•*]\s+(.*)$/.exec(line);
    if (!bullet && line.length <= 48 && !/[.!?:]$/.test(line.replace(/:$/, "")) && !/:\s/.test(line)) {
      const heading = line.replace(/:$/, ""); todo = /^(action items|next steps|follow[- ]ups?)$/i.test(heading);
      blocks.push({ type: "heading", text: heading }); continue;
    }
    const body = bullet ? bullet[1] : line;
    const labelled = /^([^:.]{2,60}):\s+(.+)$/.exec(body);
    if (bullet || todo) blocks.push({ type: todo ? "todo" : "bullet", label: labelled && !todo ? labelled[1] : "", text: labelled && !todo ? labelled[2] : body });
    else if (labelled) blocks.push({ type: "heading", text: labelled[1] }, { type: "para", text: labelled[2] });
    else blocks.push({ type: "para", text: body });
  }
  return blocks;
}
function summaryPreview(text) {
  const blocks = summaryBlocks(text);
  const first = blocks.find((block) => block.type !== "heading") || blocks[0];
  return first ? (first.label ? `${first.label}: ${first.text}` : first.text) : "";
}
async function joinMeeting(event, button) {
  const user = currentUser, generation = accountNumber;
  const isCurrent = () => validUser(user) && currentUser === user
    && auth.currentUser?.uid === user.uid && accountNumber === generation;
  if (!isCurrent()) return;
  // Open the tab inside the click so it is not treated as a popup, then point it at the meeting.
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  const label = button.textContent; button.disabled = true; button.textContent = "Opening…";
  try {
    const token = await user.getIdToken();
    if (!isCurrent()) { tab?.close(); return; }
    const response = await fetch(`${organization.meetingServiceURL}/calendar/meetings/${encodeURIComponent(event.id)}/join`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    const data = await response.json().catch(() => null);
    if (!isCurrent()) { tab?.close(); return; }
    const url = data && typeof data.url === "string" && /^https:\/\//.test(data.url) ? data.url : null;
    if (!response.ok || !url) throw new Error(data?.error || "This meeting has no link to join.");
    if (tab) tab.location.href = url; else location.href = url;
  } catch (error) {
    tab?.close();
    if (isCurrent()) message(error.message || "Couldn't open the meeting.", true);
  }
  finally { button.disabled = false; button.textContent = label; }
}
function upcomingStatus(event, now) {
  if (event.status !== "scheduled" || event.continuation_status || captureAlert(event, now)) return meetingStatus(event, now);
  if (event.capture_provider === "desktop") return "Manual recording";
  if (event.capture_provider === "cloud") {
    if (event.consent_mode === "ask") return "Approve bot to record";
    if (event.consent_mode === "approved") return event.capture_video === true ? "Bot will join · video and audio" : "Bot will join · audio only";
  }
  return "On your calendar";
}
function privateRecoveryAvailable(event) {
  return event.status === "failed" && /^[0-9a-f]{64}$/.test(event.id) && (event.recovery_status || event.recovery_available === true
    || event.audio_available === true || event.video_available === true || event.transcript_available === true || event.recovery_summary_available === true);
}
function eventRow(event, now, conflicts = new Set()) {
  const start = new Date(event.start), end = new Date(event.end);
  const live = start <= now && end > now, minutes = Math.round((start - now) / 60000);
  const row = node("div", "nt-row nt-upcoming" + (live ? " nt-live" : ""));
  row.append(node("span", "nt-time", `${timeOf(start)} – ${timeOf(end)}`));
  const main = node("span", "nt-main"); const title = node("strong", "", event.title);
  if (live) title.prepend(node("span", "nt-now", "Now"));
  else if (minutes > 0 && minutes <= 60) title.append(node("span", "nt-soon", `In ${minutes} min`));
  if (conflicts.has(event.id)) title.append(node("span", "nt-soon nt-conflict", "Conflict"));
  if (event.response === "tentative") title.append(node("span", "nt-soon nt-maybe", "Maybe"));
  main.append(title);
  const alert = captureAlert(event, now.getTime());
  const tone = alert || ["joined", "recording", "dispatching", "requesting_entry", "awaiting_admission"].includes(event.status) ? "nt-chip-live" : event.status === "scheduled" ? "nt-chip-on" : "nt-chip-off";
  const label = upcomingStatus(event, now.getTime());
  const side = node("span", "nt-row-actions");
  side.append(node("span", `nt-chip ${tone}`, label));
  const reason = stopExplanation(event, now.getTime());
  if (reason) main.append(node("span", "nt-meta", reason));
  const recoveryStatus = recoveryExplanation(event);
  if (recoveryStatus) main.append(node("span", "nt-meta", recoveryStatus));
  if (privateRecoveryAvailable(event)) {
    const files = node("a", "nt-join", "View private recording files");
    files.href = libraryURL(`calendar-recovery=${event.id}`);
    side.append(files);
  }
  const recovery = recoveryAction(event, { mac: isMac && navigator.maxTouchPoints <= 1, windows: isWindows }, now.getTime());
  if (recovery) {
    const action = node("a", "nt-join", recovery.label);
    action.href = recovery.url;
    side.append(action);
  }
  if (canRequestLiveNotetaker(event, now.getTime())) {
    const action = node("a", "nt-join", "Add Notetaker");
    action.href = libraryURL(`calendar-meeting=${event.id}`);
    side.append(action);
  }
  if (/^[0-9a-f]{64}$/.test(String(event.id)) && end > now && minutes <= 15 && !["cancelled", "declined", "failed", "completed"].includes(event.status)) {
    const join = node("button", "nt-join", "Join meeting"); join.type = "button"; join.title = "Open the meeting in a new tab";
    join.addEventListener("click", () => joinMeeting(event, join)); side.append(join);
  }
  if (event.capture_provider === "cloud" && !event.manual_desktop && event.status === "scheduled"
      && event.consent_mode === "approved" && /^[a-f0-9]{64}$/.test(event.id)) {
    const options = node("details", "nt-options");
    options.append(node("summary", "", "Options"));
    const manual = node("button", "secondary", "Turn off bot for this meeting");
    manual.type = "button";
    manual.addEventListener("click", async () => {
      const user = currentUser;
      manual.disabled = true;
      try {
        const token = await user.getIdToken();
        if (currentUser !== user) return;
        const response = await fetch(organization.meetingServiceURL + "/calendar/meetings/" + event.id + "/manual-desktop", {
          method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
          body: JSON.stringify({ recording_enabled_by_user: true })
        });
        if (!response.ok) throw new Error();
        if (user === currentUser) await loadUpcoming();
      } catch { manual.disabled = false; manual.textContent = "Couldn’t switch. Refresh to check bot status."; }
    });
    options.append(manual); side.append(options);
  }
  if (event.manual_desktop && event.status === "awaiting_consent") {
    const link = node("a", "nt-link", "Record without bot");
    link.href = meetingCaptureURL(); side.append(link);
  }
  if (alert) main.setAttribute("role", "alert");
  row.append(main, peopleChips(event.attendees), side);
  return row;
}
function filterControl(label, value, options, change) {
  const select = node("select", "nt-filter"); select.setAttribute("aria-label", label);
  for (const [key, text] of options) { const option = node("option", "", text); option.value = key; select.append(option); }
  select.value = value; select.addEventListener("change", () => change(select.value));
  return select;
}
function renderMeetings() {
  const list = el("recordings");
  document.documentElement.toggleAttribute("data-note", !!selectedNote() || sharedRecording);
  if (sharedRecording) {
    list.classList.add("nt-home");
    message("");
    return;
  }
  list.replaceChildren();
  if (selectedNote()) return renderNote();
  list.classList.add("nt-home");
  if (isTasks()) return renderTasks();
  if (isConnect()) return renderConnect();
  list.append(askPanel(null));
  const ownIDs = new Set(participantMeetings.flatMap((m) => Array.isArray(m.local_recording_ids) ? m.local_recording_ids : []));
  const combined = [...participantMeetings, ...meetings.filter((m) => !ownIDs.has(m.id))];
  const term = el("search").value.trim().toLocaleLowerCase();
  if (term.length >= 3 && term !== transcriptQuery) queueTranscriptSearch(term);
  if (term.length < 3 && transcriptQuery) resetTranscriptSearch();
  const matches = (m) => !term || transcriptHits.has(m.id) || [m.title, m.summary, ...(Array.isArray(m.attendees) ? m.attendees : [])].some((value) => typeof value === "string" && value.toLocaleLowerCase().includes(term));
  const since = pastRange === "today" ? new Date().setHours(0, 0, 0, 0) : pastRange === "7" ? Date.now() - 7 * 864e5 : pastRange === "30" ? Date.now() - 30 * 864e5 : 0;
  const withPerson = (m) => (!pastPerson || (Array.isArray(m.attendees) && m.attendees.includes(pastPerson)))
    && (pastSource === "all" || (pastSource === "shared") === !!m.shared_with_me)
    && (!pastFolder || (pastFolder.startsWith("s:") ? (sharedFolders.find((f) => "s:" + f.id === pastFolder)?.meeting_ids || []).includes(m.id) : m.folder_id === pastFolder));
  const filtered = combined.filter((m) => matches(m) && withPerson(m) && Date.parse(m.started_at) >= since).sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  const busy = meetingLoading || participantLoading;
  el("result-count").textContent = busy ? "Loading…" : term ? `${filtered.length} of ${combined.length} meetings` : `${combined.length} meetings`;

  const now = new Date();
  const horizon = new Date(now); horizon.setDate(now.getDate() + 2); horizon.setHours(0, 0, 0, 0);
  const future = upcomingEvents.filter((e) => (new Date(e.end) > now || e.status === "recording") && (e.status !== "completed" || e.capture_provider === "desktop") && matches(e)).sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const soon = future.filter((e) => new Date(e.start) < horizon);
  const upcoming = term ? future : soon.length ? soon : future.slice(0, 3);
  {
    const section = node("section", "nt-section"); section.setAttribute("aria-label", "Coming up");
    const heading = node("div", "nt-section-head"); heading.append(node("h2", "", "Coming up"));
    section.append(heading);
    if (!upcoming.length) section.append(node("p", "nt-empty", upcomingRetry ? "Couldn’t check recording status. Retrying…"
      : upcomingLoading || !upcomingLoaded ? "Loading your calendar…"
      : term ? "No upcoming meetings match your search." : future.length ? "No more meetings today or tomorrow." : "No upcoming meetings. Check your connection in Meeting calendar."));
    const priority = upcoming.filter((e, index) => index < 3 || captureAlert(e, now.getTime()));
    const shown = showAllUpcoming || term ? upcoming : priority;
    if (shown.some(event => event.status === "scheduled" && event.capture_provider === "desktop" && !event.continuation_status)) {
      const help = isWindows ? "In Notetaker AI Companion settings, check “Automatically join and record eligible meetings”. Keep the app open and this PC awake."
        : isMac && navigator.maxTouchPoints <= 1 ? "To record without a bot, start recording manually on your Mac."
        : "Check automatic joining in the Notetaker desktop app on the computer that will record.";
      section.append(node("p", "nt-meta", help));
    }
    const conflicts = new Set();
    upcoming.forEach((a, index) => { for (const b of upcoming.slice(index + 1)) if (Date.parse(b.start) < Date.parse(a.end) && Date.parse(a.start) < Date.parse(b.end)) { conflicts.add(a.id); conflicts.add(b.id); } });
    let day = "";
    for (const event of shown) {
      const label = dayLabel(new Date(event.start));
      if (label !== day) { day = label; section.append(node("h3", "nt-day", label)); }
      section.append(eventRow(event, now, conflicts));
    }
    if (upcoming.length > priority.length && !term) {
      const more = node("button", "nt-more-button secondary", showAllUpcoming ? "Show less" : `Show ${upcoming.length - priority.length} more`); more.type = "button";
      more.addEventListener("click", () => { showAllUpcoming = !showAllUpcoming; render(); }); section.append(more);
    }
    list.append(section);
  }

  const interrupted = upcomingEvents.filter(e => privateRecoveryAvailable(e) && Date.parse(e.end) <= now
    && Date.parse(e.start) > now - 14 * 864e5 && matches(e)).sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  if (interrupted.length) {
    const section = node("section", "nt-section");
    section.setAttribute("aria-label", "Private interrupted recordings");
    section.append(node("h2", "", "Private interrupted recordings"));
    for (const event of interrupted) section.append(eventRow(event, now));
    list.append(section);
  }

  const past = node("section", "nt-section"); past.setAttribute("aria-label", "Past meetings");
  const pastHead = node("div", "nt-section-head"); pastHead.append(node("h2", "", "Past meetings"));
  const counts = new Map();
  for (const m of combined) for (const person of new Set(Array.isArray(m.attendees) ? m.attendees : [])) if (typeof person === "string" && person) counts.set(person, (counts.get(person) || 0) + 1);
  const people = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([person]) => [person, personName(person)]);
  if (pastPerson && !counts.has(pastPerson)) pastPerson = "";
  const filters = node("div", "nt-filters");
  filters.append(
    filterControl("Filter by date", pastRange, [["any", "Any time"], ["today", "Today"], ["7", "Last 7 days"], ["30", "Last 30 days"]], (value) => { pastRange = value; render(); }),
    filterControl("Filter by attendee", pastPerson, [["", "Everyone"], ...people], (value) => { pastPerson = value; render(); }),
    filterControl("Filter by source", pastSource, [["all", "All notes"], ["mine", "My meetings"], ["shared", "Shared with me"]], (value) => { pastSource = value; render(); }),
    filterControl("Filter by folder", pastFolder, [["", "All folders"], ...noteFolders.map((folder) => [folder.id, folder.name]),
      ...sharedFolders.map((folder) => ["s:" + folder.id, `Shared: ${folder.name}`]), ["+", "New folder…"], ["s+", "New shared folder…"]], (value) => {
      if (value === "+") namingFolder = true; else if (value === "s+") namingShared = true; else pastFolder = value;
      render();
    }));
  if (pastFolder && !noteFolders.some((folder) => folder.id === pastFolder) && !sharedFolders.some((folder) => "s:" + folder.id === pastFolder)) pastFolder = "";
  pastHead.append(filters); past.append(pastHead);
  const openFolder = noteFolders.find((folder) => folder.id === pastFolder);
  const openShared = sharedFolders.find((folder) => "s:" + folder.id === pastFolder);
  if (openShared && !namingShared) past.append(sharedFolderPanel(openShared));
  if (namingShared) {
    const form = node("form", "nt-inline-form"), input = node("input"), save = node("button", "", "Create shared folder"), cancel = node("button", "secondary", "Cancel");
    input.id = "new-shared-folder"; input.maxLength = 80; input.required = true; input.placeholder = "Shared folder name, e.g. Peak account"; input.setAttribute("aria-label", "Shared folder name");
    save.type = "submit"; cancel.type = "button";
    cancel.addEventListener("click", () => { namingShared = false; render(); });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = await deliveryPost("/delivery/shared-folders", { create: input.value });
      if (data?.folders) { sharedFolders = data.folders; pastFolder = data.created ? "s:" + data.created : ""; }
      namingShared = false; render();
    });
    form.append(input, save, cancel); past.append(form);
  }
  if (openFolder && !namingFolder) {
    const manage = node("p", "nt-read", `Folder: ${openFolder.name} · `);
    const rename = node("button", "nt-text-button", "Rename"), remove = node("button", "nt-text-button", "Delete folder");
    rename.type = remove.type = "button";
    rename.addEventListener("click", () => { renamingFolder = true; namingFolder = true; render(); });
    remove.addEventListener("click", async () => {
      // Deleting a folder never deletes notes; they return to "No folder".
      const data = await deliveryPost("/delivery/folders", { delete: openFolder.id });
      if (data?.folders) { noteFolders = data.folders; pastFolder = ""; loadParticipantMeetings(); }
    });
    manage.append(rename, " · ", remove, " (notes are kept)"); past.append(manage);
  }
  if (namingFolder) {
    const form = node("form", "nt-inline-form"), input = node("input"), save = node("button", "", "Create folder"), cancel = node("button", "secondary", "Cancel");
    input.id = "new-note-folder"; input.maxLength = 80; input.required = true; input.placeholder = "Folder name"; input.setAttribute("aria-label", "Folder name");
    const renaming = renamingFolder && openFolder;
    if (renaming) { input.value = openFolder.name; save.textContent = "Rename folder"; }
    save.type = "submit"; cancel.type = "button";
    cancel.addEventListener("click", () => { namingFolder = renamingFolder = false; render(); });
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = await deliveryPost("/delivery/folders", renaming ? { rename: { id: openFolder.id, name: input.value } } : { create: input.value });
      if (data?.folders) { noteFolders = data.folders; if (!renaming) pastFolder = data.folders.at(-1)?.id || ""; }
      namingFolder = renamingFolder = false; render();
    });
    form.append(input, save, cancel); past.append(form);
  }
  let pastDay = "";
  for (const m of filtered) {
    const started = new Date(m.started_at);
    const label = Number.isNaN(started.getTime()) ? "Earlier" : dayLabel(started);
    if (label !== pastDay) { pastDay = label; past.append(node("h3", "nt-day", label)); }
    const fromMac = m.recording_source === "mac", fromBrowser = m.recording_source === "browser";
    const href = m.participantNote ? libraryURL(`meetings/${m.id}`)
      : fromMac ? libraryURL(`meetings/${m.id.toLowerCase()}`)
      : fromBrowser ? meetingCaptureURL("#local-recordings") : null;
    const row = node(href ? "a" : "div", "nt-row nt-past");
    if (href) row.href = href;
    row.append(node("span", "nt-time", Number.isNaN(started.getTime()) ? "" : timeOf(started)));
    const main = node("span", "nt-main"); main.append(node("strong", "", m.title));
    const hit = term && transcriptHits.get(m.id);
    const localPreview = fromMac ? (m.interrupted ? "Recording stopped early. Open to review what was saved." : "View meeting details")
      : fromBrowser ? "Open the browser that captured this meeting to view the recording."
      : "Open Notetaker AI on the device that captured this meeting.";
    const preview = hit ? `Transcript: ${hit}` : m.participantNote ? summaryPreview(m.summary) : localPreview;
    if (preview) main.append(node("span", "nt-preview", preview));
    const ready = m.participantNote && String(m.summary || "").trim();
    if (m.participantNote && !ready) main.append(node("span", "nt-preview", "No summary yet"));
    if (m.shared_with_me) main.querySelector("strong").append(node("span", "nt-soon nt-maybe", "Shared with you"));
    if (m.tasks_done) main.querySelector("strong").append(node("span", "nt-soon nt-done", `${m.tasks_done} done`));
    row.append(main, peopleChips(m.attendees), node("span", "nt-length", lengthLabel(m.duration_seconds)));
    if (!ready && !m.participantNote) row.append(node("span", "nt-chip nt-chip-off", fromMac ? (m.interrupted ? "Partial recording" : "Mac recording") : fromBrowser ? "In browser" : "Saved locally"));
    past.append(row);
  }
  if (!filtered.length && !busy) past.append(node("p", "nt-empty", term || pastPerson || pastRange !== "any" ? "No meetings match. Try a different search or filter." : "No meeting notes yet. Record a meeting or sync a recording from your phone."));
  list.append(past);
  if (participantFirstPageReady && !meetingLoading && !meetingError && !participantError) {
    markReady("reel:meetings-first-page");
    if (!participantLoading) markReady("reel:meetings-ready");
  }
  if (meetingError || participantError) message([meetingError, participantError].filter(Boolean).join(" "), true);
  else message(busy && !combined.length ? "Loading meetings…" : "");
}
// Structured transcript segments carry the timing and verified platform speaker labels.
function transcriptBlocks(recorded) {
  const wrap = node("div", "nt-transcript");
  if (!Array.isArray(note.segments) || !note.segments.length) return null;
  const notice = typeof note.transcript_text === "string" && note.transcript_text.match(/^Speaker identification [^\n]+/);
  if (notice) wrap.append(node("p", "nt-read", notice[0]));
  const unavailable = note.segments[0]?.speaker_attribution === "unavailable";
  const turns = note.segments.map(segment => {
    const speaker = !unavailable && ["google_meet_caption", "teams_caption"].includes(segment.speaker_source)
      && segment.speaker_match === "caption_text_match" && typeof segment.speaker_name === "string"
      && segment.speaker_name.length <= 120 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(segment.speaker_name)
      ? segment.speaker_name.trim() : "";
    const anonymous = segment.speaker_source === "audio" && /^Speaker [1-9]\d*$/.test(segment.speaker_name) ? segment.speaker_name : "";
    const label = typeof segment.speaker_label === "string" && segment.speaker_label.length <= 120 &&
      !/[<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(segment.speaker_label) ? segment.speaker_label.trim() : "";
    const browser = segment.label_source === "browser_caption" && label ? label + " (browser caption)" :
      segment.label_source === "audio" && /^Speaker [1-9]\d?$/.test(label) ? label : "";
    return { segment, label: speaker || anonymous || browser };
  });
  let hasGaps = false;
  const contiguous = (a, b) => Number.isFinite(a.end) && Number.isFinite(b.start)
    && b.start >= a.start && Math.abs(b.start - a.end) <= 0.5;
  for (let i = 0; i < turns.length; i++) {
    const first = turns[i];
    const group = [first];
    // Keep a short unmatched phrase inline only between matching speaker turns.
    // Preserve every source segment, including its playback time and attribution.
    while (first.label && i + 2 < turns.length) {
      const previous = turns[i].segment;
      const gap = turns[i + 1], next = turns[i + 2];
      if (gap.label || first.label !== next.label
          || first.segment.speaker_id !== next.segment.speaker_id
          || first.segment.speaker_source !== next.segment.speaker_source
          || first.segment.label_source !== next.segment.label_source
          || !contiguous(previous, gap.segment) || !contiguous(gap.segment, next.segment)
          || gap.segment.end - gap.segment.start > 10 || next.segment.start - first.segment.start > 90) break;
      group.push(gap, next);
      i += 2;
    }
    const block = node("div", "nt-turn nt-timed");
    const stamp = node("span", "nt-stamp", Number.isFinite(first.segment.start) ? duration(first.segment.start) : "");
    const playable = start => recorded && Number.isFinite(start) && start >= 0;
    if (playable(first.segment.start)) {
      const seek = node("button", "mp-time", stamp.textContent);
      seek.type = "button";
      seek.setAttribute("aria-label", "Play from " + stamp.textContent);
      seek.onclick = () => openMeetingPlayer(recorded, first.segment.start);
      stamp.replaceChildren(seek);
    }
    const content = node("div", "");
    const line = node("p", "");
    content.append(node("strong", "nt-turn-head", first.label || "Speaker unknown"), line);
    for (const { segment, label } of group) {
      const mixed = group.length > 1;
      const part = mixed ? node("span", "", (segment.text || "").trim()) : line;
      if (mixed) {
        if (line.childNodes.length) line.append(" ");
        line.append(part);
        part.dataset.stamp = duration(segment.start);
        if (!label) {
          hasGaps = true;
          part.className = "nt-unattributed";
          part.title = "Speaker unverified";
          part.setAttribute("aria-description", "Speaker unverified");
        }
      } else part.textContent = segment.text || "";
      if (playable(segment.start)) {
        part.classList.add("mp-seek");
        part.onclick = () => { if (window.getSelection().isCollapsed) openMeetingPlayer(recorded, segment.start); };
      }
    }
    block.append(stamp, content);
    wrap.append(block);
  }
  if (hasGaps) wrap.prepend(node("p", "nt-read", "Dotted underlines mark words whose speaker could not be verified."));
  return wrap;
}
async function copyText(button, text) {
  const label = button.textContent;
  try { await navigator.clipboard.writeText(text); button.textContent = "Copied"; }
  catch { button.textContent = "Couldn't copy"; }
  setTimeout(() => { button.textContent = label; }, 1600);
}
const taskKey = (id) => organizationStorageKey(`reel-tasks:${currentUser?.uid}:${id}`);
// Action items read "Owner: task" or "Owner unconfirmed: task". Show the owner as a label.
function taskParts(text) {
  const match = /^([^:]{2,40}):\s+(.+)$/.exec(String(text));
  if (!match) return { owner: "", task: String(text) };
  return { owner: /^owner unconfirmed$/i.test(match[1].trim()) ? "" : match[1].trim(), task: match[2] };
}
function taskLabel(text) {
  const { owner, task } = taskParts(text);
  const label = node("label", "", task);
  if (owner) label.prepend(node("span", "nt-owner", owner));
  return label;
}
function doneTasks(id) { try { const value = JSON.parse(localStorage.getItem(taskKey(id)) || "[]"); return new Set(Array.isArray(value) ? value : []); } catch { return new Set(); } }
function saveTasks(id, done) { try { localStorage.setItem(taskKey(id), JSON.stringify([...done])); } catch { /* ticks then last only for this visit */ } }
function noteMarkdown(blocks, people, meta, transcriptText) {
  const lines = [`# ${note.title}`, "", meta];
  if (people.length) lines.push("", `Attendees: ${people.map(personName).join(", ")}`);
  for (const block of blocks) {
    if (block.type === "heading") lines.push("", `## ${block.text}`, "");
    else if (block.type === "para") lines.push(block.text, "");
    else lines.push(`${block.type === "todo" ? "- [ ]" : "-"} ${block.label ? `**${block.label}:** ` : ""}${block.text}`);
  }
  if (transcriptText) lines.push("", "## Transcript", "", transcriptText);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}
// One list of action items across every meeting, open ones first by meeting date.
const TEMPLATE_NAMES = { standard: "Standard", client: "Client call", internal: "Team sync", one_on_one: "1:1", sales: "Sales call", brief: "Short" };
const LANGUAGE_NAMES = { "": "Meeting language", en: "English", es: "Spanish", fr: "French", de: "German", pt: "Portuguese", it: "Italian", nl: "Dutch",
  hi: "Hindi", ja: "Japanese", zh: "Chinese", ko: "Korean", ru: "Russian", tr: "Turkish", ar: "Arabic", id: "Indonesian" };
function renderTasks() {
  const list = el("recordings");
  el("result-count").textContent = participantLoading ? "Loading…" : "";
  const section = node("section", "nt-section"); section.setAttribute("aria-label", "Tasks");
  const head = node("div", "nt-section-head"); head.append(node("h2", "", "Action items across your meetings"));
  const filters = node("div", "nt-filters");
  filters.append(filterControl("Show", taskFilter, [["open", "Open"], ["done", "Done"], ["all", "All"]], (value) => { taskFilter = value; render(); }));
  head.append(filters); section.append(head);
  const term = el("search").value.trim().toLocaleLowerCase(); let shown = 0, open = 0;
  for (const m of [...participantMeetings].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at))) {
    const items = [
      ...summaryBlocks(m.summary).filter((block) => block.type === "todo").map((block) => ({ key: block.text, text: block.text, done: m.task_state?.[block.text] === true })),
      ...(Array.isArray(m.added_tasks) ? m.added_tasks.map((task) => ({ key: task.id, text: task.text, done: task.done === true })) : []),
    ];
    open += items.filter((item) => !item.done).length;
    const visible = items.filter((item) => (taskFilter === "all" || (taskFilter === "done") === item.done) && (!term || item.text.toLocaleLowerCase().includes(term) || m.title.toLocaleLowerCase().includes(term)));
    if (!visible.length) continue;
    const started = new Date(m.started_at);
    const title = node("h3", "nt-day"); const link = node("a", "nt-link", m.title); link.href = libraryURL(`meetings/${m.id}`);
    title.append(link, ` · ${Number.isNaN(started.getTime()) ? "" : dayLabel(started)}`); section.append(title);
    const checklist = node("ul", "nt-checklist nt-tasklist");
    for (const item of visible) {
      const row = node("li"), box = node("input"), label = taskLabel(item.text);
      box.type = "checkbox"; box.checked = item.done; box.id = `task-${shown++}`; label.htmlFor = box.id; row.classList.toggle("done", item.done);
      box.addEventListener("change", async () => {
        const data = await deliveryPost(`/delivery/meetings/${m.id}/tasks`, { task: item.key, done: box.checked });
        if (data?.meeting) {
          const state = data.meeting.workspace || {};
          m.task_state = Object.fromEntries(Object.entries(state.tasks || {}).map(([text, value]) => [text, value?.done === true]));
          m.added_tasks = (state.added_tasks || []).map((task) => ({ id: task.id, text: task.text, done: task.done === true }));
        }
        render();
      });
      row.append(box, label); checklist.append(row);
    }
    section.append(checklist);
  }
  if (!shown && !participantLoading) section.append(node("p", "nt-empty", term ? "No action items match your search." : taskFilter === "open" ? "Nothing open. Every action item from your meetings is ticked off." : "No action items yet."));
  head.querySelector("h2").textContent = `Action items across your meetings${open ? ` (${open} open)` : ""}`;
  list.append(section); message(participantError || "", !!participantError);
}
function resetTranscriptSearch() {
  clearTimeout(transcriptTimer);
  ++transcriptSearchNumber;
  transcriptQuery = "";
  transcriptHits = new Map();
}
function queueTranscriptSearch(term) {
  resetTranscriptSearch();
  transcriptQuery = term;
  const user = currentUser, generation = accountNumber, number = transcriptSearchNumber;
  const current = () => validUser(user) && currentUser === user && auth.currentUser?.uid === user.uid &&
    accountNumber === generation && transcriptSearchNumber === number && el("search").value.trim().toLocaleLowerCase() === term;
  transcriptTimer = setTimeout(async () => {
    if (!current()) return;
    try {
      const token = await user.getIdToken();
      if (!current()) return;
      const response = await fetch(`${organization.deliveryServiceURL}/delivery/search?q=${encodeURIComponent(term)}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
      const data = response.ok ? await response.json() : null;
      if (!current()) return;
      transcriptHits = new Map((data?.results || []).filter((r) => r && typeof r.id === "string").map((r) => [r.id, String(r.snippet || "")]));
      render();
    } catch { /* title and summary matching still works */ }
  }, 350);
}
const ASK_PROMPTS = {
  home: ["What are my open action items from this week?", "What did we decide about budgets recently?", "Summarise this week's client calls"],
  note: ["Write a follow-up email to the attendees", "What were the main disagreements?", "Suggest questions for the next meeting"],
};
function sharedFolderPanel(folder) {
  const panel = node("section", "nt-share"); panel.setAttribute("aria-label", `Shared folder ${folder.name}`);
  const editor = folder.role === "editor";
  panel.append(node("h3", "", `Shared folder: ${folder.name}`),
    node("p", "nt-read", `${folder.meeting_ids.length} ${folder.meeting_ids.length === 1 ? "meeting" : "meetings"}. Everyone below can open them. Add a meeting from its own page with "Add to shared folder".`));
  const update = async (body) => { const data = await deliveryPost("/delivery/shared-folders", { id: folder.id, ...body }); if (data?.folders) { sharedFolders = data.folders;
    if (data.invitations) invitationNote = data.invitations.emailed.length ? `Added and emailed ${data.invitations.emailed.join(", ")}.` : `Added ${data.invitations.failed.join(", ")}, but the email didn't send.`;
    loadParticipantMeetings(); } return data; };
  const list = node("ul", "nt-share-list");
  for (const member of folder.members) {
    const item = node("li"); item.append(node("span", "", member.email));
    if (member.email === folder.owner) item.append(node("span", "nt-role", "Owner"));
    else if (editor) {
      // Only the folder's owner decides who is in it and what they can do.
      if (folder.is_owner) item.append(filterControl(`Access for ${member.email}`, member.role, [["editor", "Can edit"], ["viewer", "Can view"]], (value) => update({ add_member: member.email, role: value })));
      else item.append(node("span", "nt-role", member.role === "editor" ? "Can edit" : "Can view"));
      const remove = node("button", "secondary", "Remove"); remove.type = "button"; remove.addEventListener("click", () => update({ remove_member: member.email })); item.append(remove);
    } else item.append(node("span", "nt-role", member.role === "editor" ? "Can edit" : "Can view"));
    list.append(item);
  }
  panel.append(list);
  if (folder.is_owner) {
    const form = node("form", "nt-inline-form"), input = node("input"), role = filterControl("Access for the person added", "viewer", [["editor", "Can edit"], ["viewer", "Can view"]], () => {}), add = node("button", "", "Add person");
    input.type = "email"; input.id = "folder-member"; input.required = true; input.placeholder = `name@${organization.allowedEmailDomain || "company.com"}`; input.setAttribute("aria-label", "Email to add"); add.type = "submit";
    form.addEventListener("submit", (event) => { event.preventDefault(); update({ add_member: input.value.trim(), role: role.value }); });
    form.append(input, role, add); panel.append(form);
  }
  if (invitationNote) panel.append(node("p", "nt-banner", invitationNote));
  const footer = node("p", "nt-read");
  if (folder.is_owner) {
    const remove = node("button", "nt-text-button", "Delete shared folder"); remove.type = "button";
    remove.addEventListener("click", async () => { const data = await update({ delete: true }); if (data) pastFolder = ""; render(); });
    footer.append(remove, " (meetings stay with the people who were in them)");
  } else {
    const leave = node("button", "nt-text-button", "Leave this folder"); leave.type = "button";
    leave.addEventListener("click", async () => { await update({ remove_member: currentUser.email }); pastFolder = ""; render(); });
    footer.append(leave);
  }
  panel.append(footer);
  return panel;
}
function promptChips(meetingId, ask) {
  const scope = meetingId ? "note" : "all";
  const saved = [...savedPrompts.mine.map((p) => ({ ...p, mine: true, team: false })), ...savedPrompts.team.map((p) => ({ ...p, team: true }))]
    .filter((p) => p.scope === scope || p.scope === "all");
  const prompts = node("div", "nt-prompts");
  for (const prompt of saved) {
    const chip = node("span", "nt-saved-prompt");
    const run = node("button", "nt-prompt nt-prompt-saved", prompt.title); run.type = "button"; run.title = prompt.text + (prompt.team ? " (shared with the team)" : "");
    run.addEventListener("click", () => ask(prompt.text)); chip.append(run);
    if (prompt.mine) {
      const remove = node("button", "nt-prompt-remove", "×"); remove.type = "button"; remove.setAttribute("aria-label", `Delete saved prompt ${prompt.title}`);
      remove.addEventListener("click", async () => { const data = await deliveryPost("/delivery/prompts", { delete: prompt.id }); if (data?.mine) { savedPrompts = data; render(); } });
      chip.append(remove);
    }
    prompts.append(chip);
  }
  for (const text of ASK_PROMPTS[meetingId ? "note" : "home"]) {
    const chip = node("button", "nt-prompt", text); chip.type = "button"; chip.addEventListener("click", () => ask(text)); prompts.append(chip);
  }
  return prompts;
}
function savePromptForm(meetingId) {
  if (!savingPrompt) {
    const open = node("button", "nt-text-button", "Save this question"); open.type = "button";
    open.addEventListener("click", () => { savingPrompt = true; render(); });
    return open;
  }
  const form = node("form", "nt-inline-form"), title = node("input"), team = node("input"), teamLabel = node("label", "nt-check"), save = node("button", "", "Save"), cancel = node("button", "secondary", "Cancel");
  title.id = "prompt-title"; title.maxLength = 60; title.required = true; title.placeholder = "Short name, e.g. Weekly wins"; title.setAttribute("aria-label", "Prompt name");
  team.type = "checkbox"; team.id = "prompt-team"; teamLabel.htmlFor = team.id; teamLabel.append(team, " Share with the team");
  save.type = "submit"; cancel.type = "button"; cancel.addEventListener("click", () => { savingPrompt = false; render(); });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = await deliveryPost("/delivery/prompts", { save: { title: title.value, text: askState.question, scope: meetingId ? "note" : "all", team: team.checked } });
    if (data?.mine) savedPrompts = data;
    savingPrompt = false; render();
  });
  form.append(title, teamLabel, save, cancel);
  return form;
}
async function loadConnect() {
  try {
    const token = await currentUser.getIdToken();
    const response = await fetch(organization.deliveryServiceURL + "/delivery/mcp-tokens", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    const data = response.ok ? await response.json() : null;
    connectState = { ...connectState, tokens: data?.tokens || [], endpoint: data?.endpoint || "", loaded: true };
  } catch { connectState = { ...connectState, loaded: true }; }
  if (isConnect()) render();
}
function codeBlock(text, label) {
  const wrap = node("div", "nt-code"), pre = node("pre"), copy = node("button", "secondary", "Copy");
  pre.textContent = text; copy.type = "button"; copy.setAttribute("aria-label", `Copy ${label}`); copy.addEventListener("click", () => copyText(copy, text));
  wrap.append(pre, copy); return wrap;
}
function renderConnect() {
  const list = el("recordings"); el("result-count").textContent = ""; message("");
  if (!connectState.loaded) { loadConnect(); list.append(node("p", "nt-empty", "Loading your connections…")); return; }
  const page = node("section", "nt-connect");
  page.append(node("p", "nt-lede", "Let Claude, ChatGPT or another assistant read your meeting notes. It sees only the meetings you can open here, and it can't change anything."));
  const endpoint = connectState.endpoint || organization.deliveryServiceURL + "/mcp";
  if (connectState.created) {
    const token = connectState.created.token;
    const box = node("div", "nt-share");
    box.append(node("h3", "", "Your new connection key"), node("p", "nt-banner", "Copy it now. For your security it won't be shown again."), codeBlock(token, "connection key"),
      node("h3", "", "Claude Code"), codeBlock(`claude mcp add --transport http reel-notetaker ${endpoint} --header "Authorization: Bearer ${token}"`, "Claude Code command"),
      node("h3", "", "Claude Desktop, Cursor and others (config file)"),
      codeBlock(JSON.stringify({ mcpServers: { "reel-notetaker": { command: "npx", args: ["-y", "mcp-remote@0.16.6", endpoint, "--header", `Authorization: Bearer ${token}`] } } }, null, 2), "config"),
      node("p", "nt-read", "ChatGPT and claude.ai web connectors need a sign-in flow this connection doesn't offer yet; use Claude Code or a desktop app."));
    const done = node("button", "", "I've copied it"); done.type = "button"; done.addEventListener("click", () => { connectState = { ...connectState, created: null }; render(); });
    box.append(done); page.append(box);
  }
  page.append(node("h3", "", "What the assistant can do"));
  const tools = node("ul", "nt-points");
  for (const line of ["List your meetings and their summaries", "Open one meeting: summary, action items, your private notes and the transcript", "Search every transcript for exact words", "List action items across meetings and whether they're done"]) tools.append(node("li", "", line));
  page.append(tools, node("h3", "", "Your connections"));
  const rows = node("ul", "nt-share-list");
  if (!connectState.tokens.length) rows.append(node("li", "nt-empty", "No connections yet."));
  for (const item of connectState.tokens) {
    const row = node("li"), revoke = node("button", "secondary", "Revoke"); revoke.type = "button";
    revoke.addEventListener("click", async () => { const data = await deliveryPost("/delivery/mcp-tokens", { revoke: item.id }); if (data) { connectState = { ...connectState, tokens: data.tokens }; render(); } });
    row.append(node("span", "", item.label), node("span", "nt-role", `Added ${new Date(item.created * 1000).toLocaleDateString()}`), revoke); rows.append(row);
  }
  const form = node("form", "nt-inline-form"), label = node("input"), create = node("button", "", "Create connection key");
  label.id = "connect-label"; label.maxLength = 60; label.required = true; label.placeholder = "Name it, e.g. Claude on my laptop"; label.setAttribute("aria-label", "Connection name"); create.type = "submit";
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = await deliveryPost("/delivery/mcp-tokens", { create: label.value });
    if (data?.created) { connectState = { ...connectState, tokens: data.tokens, endpoint: data.endpoint, created: data.created }; render(); }
  });
  form.append(label, create);
  page.append(rows, form, node("p", "nt-read", `Server address: ${endpoint}`));
  list.append(page);
}
function askPanel(meetingId) {
  const panel = node("section", "nt-ask"); panel.setAttribute("aria-label", "Ask about your meetings");
  const form = node("form", "nt-ask-form"), input = node("input"), go = node("button", "", askState.busy ? "Thinking…" : "Ask");
  input.id = meetingId ? "ask-note" : "ask-home"; input.type = "text"; input.maxLength = 1000;
  input.placeholder = meetingId ? "Ask about this meeting" : "Ask about your meetings, e.g. what did Peak decide on budgets?";
  input.setAttribute("aria-label", input.placeholder); go.type = "submit"; go.disabled = askState.busy;
  if (askState.scope === meetingId) input.value = askState.question;
  const ask = async (question) => {
    question = question.trim(); if (!question || askState.busy) return;
    askState = { question, answer: null, citations: [], busy: true, error: "", scope: meetingId }; savingPrompt = false; render();
    const data = await deliveryPost("/delivery/ask", meetingId ? { question, meeting_id: meetingId } : { question });
    askState = { ...askState, busy: false, answer: data?.answer || null, citations: Array.isArray(data?.citations) ? data.citations : [],
      error: data ? "" : "Couldn't get an answer. Try again." };
    render();
  };
  form.addEventListener("submit", (event) => { event.preventDefault(); ask(input.value); });
  form.append(input, go); panel.append(form);
  if (askState.scope === meetingId && (askState.answer || askState.error || askState.busy)) {
    const answer = node("div", "nt-answer");
    if (askState.busy) answer.append(node("p", "nt-read", "Reading your meetings…"));
    else if (askState.error) answer.append(node("p", "nt-empty", askState.error));
    else {
      for (const line of askState.answer.split("\n")) if (line.trim()) answer.append(node(/^\s*[-•]\s/.test(line) ? "li" : "p", "", line.replace(/^\s*[-•]\s/, "")));
      if (askState.citations.length) {
        const sources = node("p", "nt-read", "From: ");
        askState.citations.forEach((cite, index) => {
          const link = node("a", "nt-link", cite.title || "a meeting"); link.href = libraryURL(`meetings/${cite.id}`);
          if (index) sources.append(", "); sources.append(link);
        });
        answer.append(sources);
      }
      const copy = node("button", "nt-text-button", "Copy answer"); copy.type = "button";
      copy.addEventListener("click", () => copyText(copy, askState.answer));
      const actionsRow = node("div", "nt-answer-actions"); actionsRow.append(copy, savePromptForm(meetingId)); answer.append(actionsRow);
    }
    panel.append(answer);
  } else {
    const prompts = promptChips(meetingId, ask);
    panel.append(prompts);
  }
  return panel;
}
async function deliveryPost(path, body) {
  if (!validUser(currentUser) || workspaceBusy) return null;
  workspaceBusy = true;
  try {
    const token = await currentUser.getIdToken();
    const response = await fetch(organization.deliveryServiceURL + path, { method: "POST", cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => null);
    if (!response.ok) { message(data?.error || "Couldn't save that change. Try again.", true); return null; }
    return data;
  } catch { message("Couldn't save that change. Check your connection and try again.", true); return null; }
  finally { workspaceBusy = false; }
}
// Every change to a note returns the note as it now stands for this reader.
async function noteChange(path, body) {
  const id = note?.id; if (!id) return;
  const data = await deliveryPost(`/delivery/meetings/${id}/${path}`, body);
  if (data?.meeting?.id === id && selectedNote() === id) { note = data.meeting; render(); }
}
// Only link a verbatim phrase to a single matching transcript passage. A
// paraphrase or an ambiguous match is not a reliable timestamp.
function transcriptLinks(transcript, jump) {
  const phrases = new Map();
  function windows(text) {
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    return words.slice(5).map((_, i) => words.slice(i, i + 6).join(" "));
  }
  for (const passage of transcript.querySelectorAll(".nt-turn p:not(:has([data-stamp])), .nt-turn [data-stamp]")) {
    for (const phrase of new Set(windows(passage.textContent))) {
      phrases.set(phrase, phrases.has(phrase) ? null : passage);
    }
  }
  return (target, text) => {
    const hits = new Set(windows(text).map(key => phrases.get(key)).filter(Boolean));
    if (hits.size !== 1) return;
    const [passage] = hits;
    const stamp = passage.dataset.stamp || passage.closest(".nt-turn").querySelector(".nt-stamp")?.textContent;
    const link = node("button", "nt-text-button nt-source", stamp || "View passage");
    link.type = "button";
    link.setAttribute("aria-label", stamp ? "Show transcript at " + stamp : "Show matching transcript passage");
    link.addEventListener("click", () => jump(passage));
    target.append(" ", link);
  };
}

function renderRecap(summary, blocks, checklist, people, cite) {
  const groups = [];
  for (const block of blocks) {
    if (block.type === "heading" || !groups.length) groups.push({ title: block.type === "heading" ? block.text : "", rows: [] });
    if (block.type !== "heading") groups.at(-1).rows.push(block);
  }
  const structured = groups.some(g => /^(outcome|overview|summary)$/i.test(g.title) && g.rows.length);
  const draw = (parent, group) => {
    if (group.title) parent.append(node("h3", "", group.title));
    let list = null;
    for (const block of group.rows) {
      const bullet = block.type === "bullet";
      if (!bullet) list = null;
      if (bullet && !list) { list = node("ul", "nt-points"); parent.append(list); }
      const item = node(bullet ? "li" : "p");
      if (block.label) item.append(node("strong", "", block.label + ": "));
      item.append(block.text); cite(item, block.text);
      (list || parent).append(item);
    }
  };
  const actions = () => {
    if (!checklist.children.length) return;
    const email = (currentUser.email || '').toLowerCase();
    const names = [email, currentUser.displayName, email && personName(email)].filter(Boolean).map(x => x.trim().toLowerCase());
    const mine = node("ul", "nt-checklist"), team = node("ul", "nt-checklist"), pending = node("ul", "nt-checklist");
    const first = names.filter(n => !n.includes("@")).map(n => n.split(" ")[0]);
    for (const row of [...checklist.children]) {
      const owner = row.querySelector(".nt-owner")?.textContent.toLowerCase();
      if (!owner || owner.startsWith("suggested · ")) { pending.append(row); continue; }
      const uniqueName = !people.some(p => {
        const other = personName(p).toLowerCase();
        return p.toLowerCase() !== email && (other === owner || other.split(" ")[0] === owner);
      });
      const direct = owner === email || (uniqueName && (names.includes(owner) ||
        (first.includes(owner) && people.some(p => p.toLowerCase() === email))));
      (direct ? mine : team).append(row);
    }
    for (const [title, rows] of [["My action items", mine], ["Team action items", team], ["Owner unconfirmed", pending]]) {
      if (rows.children.length) summary.append(node("h3", "", title + " (" + rows.children.length + ")"), rows);
    }
  };
  // Tasks already have a checklist. Preserve all other text in custom notes.
  const body = groups.map(g => ({ title: g.title, rows: g.rows.filter(b => b.type !== "todo") }))
    .filter((g, i) => g.rows.length || !groups[i].rows.length);
  if (!structured) {
    for (const group of body) draw(summary, group);
    actions();
    return;
  }
  const lead = body.filter(g => /^(outcome|overview|summary|decisions|confirmed decisions)$/i.test(g.title));
  for (const g of lead) draw(summary, g);
  actions();
  const details = node("details", "nt-discussion");
  details.append(node("summary", "", "Discussion details"));
  for (const g of body) {
    if (lead.includes(g)) continue;
    draw(/^(key points|discussion|topics|highlights)$/i.test(g.title) ? details : summary, g);
  }
  if (details.children.length > 1) summary.append(details);
}

function renderNote() {
  const list = el("recordings"); list.classList.add("nt-home");
  el("result-count").textContent = "";
  if (!validUser(currentUser)) return;
  if (noteLoading) { message("Loading meeting notes…"); return; }
  if (noteError) { message(noteError, true); return; }
  if (!note) return;
  message("");
  const ws = note.workspace && typeof note.workspace === "object" ? note.workspace : null;
  const canEdit = !!ws?.can_edit;
  const article = node("article", "nt-note");
  const back = node("a", "nt-link", "← All meetings"); back.href = libraryURL("meetings");
  const started = new Date(note.started_at);
  const meta = Number.isNaN(started.getTime()) ? "Date unavailable" : `${dayLabel(started)}, ${started.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })} · ${timeOf(started)} · ${lengthLabel(note.duration_seconds)}`;
  const head = node("header", "nt-note-head"); head.append(node("h2", "", note.title), node("p", "nt-meta", meta));
  if (note.private_copy) {
    article.append(back, head);
    if (note.interrupted) article.append(node("p", "nt-warning", "Partial recording · Audio stopped early. These notes cover only the saved portion."));
    if (note.audio_bytes === undefined) {
      article.append(node("p", "nt-meta", "Only meeting details have synced. Enable “Sync Mac meetings to my account” in Notetaker AI settings on the recording Mac, then refresh here."));
    } else {
      article.append(node("p", "nt-meta", "Private to you · Recorded on Mac"));
      if (note.audio_bytes > 0 && note.uploaded === note.audio_bytes) article.append(audioControl(note));
      else article.append(node("p", "nt-meta", note.audio_bytes ? "Audio is syncing. Refresh to check progress." : "No audio available."));
      for (const [title, text] of [["Summary", note.summary], ["Transcript", note.transcript]]) {
        article.append(node("h3", "", title), node("div", "nt-private-text", text || "Nothing available yet."));
      }
    }
    list.append(article); return;
  }
  const localAudioID = note.local_recording_ids?.find(id => /^[0-9a-f-]{36}$/i.test(id));
  if (localAudioID) head.append(audioControl({ id: localAudioID.toLowerCase() }));
  const recorded = noteRecording || upcomingEvents.find(e => e.note_id === note.id && (e.video_available || e.audio_available));
  for (const kind of ["video", "audio"]) {
    if (!recorded?.[kind + "_available"]) continue;
    const play = node("button", "nt-join", "Play " + kind);
    play.type = "button";
    play.onclick = () => openMeetingPlayer(recorded, 0, kind);
    head.append(play);
  }
  const unique = (value) => [...new Set((Array.isArray(value) ? value : []).filter((item) => typeof item === "string" && item))];
  const people = unique(note.attendees), recipients = unique(note.recipients), invited = unique(ws?.shared_with);
  if (people.length) {
    const chips = node("div", "nt-attendees");
    for (const person of people) { const chip = node("span", "nt-person", personName(person)); chip.title = person; chips.append(chip); }
    head.append(chips);
  }
  const reach = recipients.length + invited.length;
  if (reach) {
    const shared = node("p", "nt-shared", `Notes shared with ${reach === 1 ? "1 person" : `${reach} people`}${ws?.link_access === "organization" ? ", and anyone at your company who has the link" : ""}`);
    shared.title = [...recipients, ...invited].join(", "); head.append(shared);
  }
  if (ws?.access === "organization") head.append(node("p", "nt-banner", "You opened this note from a link. You can read the summary. Ask someone who was in the meeting to invite you for the transcript."));
  if (ws?.access === "shared") head.append(node("p", "nt-banner", "This note was shared with you."));

  const transcriptText = typeof note.transcript_text === "string" && note.transcript_text ? note.transcript_text
    : Array.isArray(note.segments) ? note.segments.map((s) => s.text || "").join("\n") : "";
  const original = typeof note.summary === "string" ? note.summary : "";
  const edited = ws?.summary && typeof ws.summary.text === "string" ? ws.summary : null;
  const summaryText = edited ? edited.text : original;
  const blocks = summaryBlocks(summaryText);
  const tasks = blocks.filter((block) => block.type === "todo").map((block) => block.text);

  const actions = node("div", "nt-actions");
  const action = (label, run, className = "secondary") => { const button = node("button", className, label); button.type = "button"; button.addEventListener("click", () => run(button)); actions.append(button); return button; };
  if (ws?.can_share) action(sharingOpen ? "Close sharing" : "Share", () => { sharingOpen = !sharingOpen; render(); }, "");
  if (summaryText) action("Copy summary", (button) => copyText(button, `${note.title}\n\n${summaryText}`));
  if (transcriptText) action("Copy transcript", (button) => copyText(button, transcriptText));
  action("Copy as Markdown", (button) => copyText(button, noteMarkdown(blocks, people, meta, transcriptText)));
  action("Copy link", (button) => copyText(button, location.href));
  const notion = validNotionURL(note.notes_url) || validNotionURL(note.notion_url);
  if (notion) { const link = node("a", "button secondary", "Open in Notion"); link.href = notion.href; link.target = "_blank"; link.rel = "noopener noreferrer"; actions.append(link); }
  if (ws && ws.access !== "organization") {
    actions.append(filterControl("Folder for this note", ws.folder_id || "", [["", "No folder"], ...noteFolders.map((folder) => [folder.id, folder.name])],
      (value) => noteChange("folder", { folder_id: value || null })));
    const inShared = sharedFolders.filter((folder) => folder.meeting_ids.includes(note.id));
    const addable = ws.can_share ? sharedFolders.filter((folder) => folder.role === "editor" && !folder.meeting_ids.includes(note.id)) : [];
    if (addable.length) {
      actions.append(filterControl("Add to a shared folder", "", [["", "Add to shared folder…"], ...addable.map((folder) => [folder.id, folder.name])], async (value) => {
        if (!value) return;
        const data = await deliveryPost("/delivery/shared-folders", { id: value, add_meeting: note.id });
        if (data?.folders) { sharedFolders = data.folders; loadNote(); }
      }));
    }
    if (inShared.length) head.append(node("p", "nt-shared", `In shared ${inShared.length === 1 ? "folder" : "folders"}: ${inShared.map((folder) => folder.name).join(", ")}`));
  }

  let sharing = null;
  if (ws?.can_share && sharingOpen) {
    sharing = node("section", "nt-share"); sharing.setAttribute("aria-label", "Share notes");
    sharing.append(node("h3", "", "Share notes"));
    const peopleList = node("ul", "nt-share-list");
    for (const person of recipients) { const item = node("li"); item.append(node("span", "", person), node("span", "nt-role", "In the meeting")); peopleList.append(item); }
    for (const person of invited) {
      const item = node("li"), remove = node("button", "secondary", "Remove"); remove.type = "button";
      remove.addEventListener("click", () => noteChange("share", { remove: [person] }));
      const role = filterControl(`Access for ${person}`, ws.roles?.[person] === "viewer" ? "viewer" : "editor",
        [["editor", "Can edit"], ["viewer", "Can view"]], (value) => noteChange("share", { roles: { [person]: value } }));
      item.append(node("span", "", person), role, remove); peopleList.append(item);
    }
    const form = node("form", "nt-inline-form"), input = node("input"), invite = node("button", "", "Invite");
    input.type = "email"; input.id = "share-email"; input.required = true; input.placeholder = `name@${organization.allowedEmailDomain || "company.com"}`; input.setAttribute("aria-label", "Email to invite");
    invite.type = "submit";
    const newRole = filterControl("Access for the person invited", "editor", [["editor", "Can edit"], ["viewer", "Can view"]], () => {});
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = await deliveryPost(`/delivery/meetings/${note.id}/share`, { add: [input.value.trim()], role: newRole.value });
      if (data?.meeting) {
        const sent = data.invitations?.emailed || [], failed = data.invitations?.failed || [];
        invitationNote = sent.length ? `Invited and emailed ${sent.join(", ")}.` : failed.length ? `Invited ${failed.join(", ")}, but the email didn't send. Share the link with them directly.` : "Already has access.";
        note = data.meeting; render();
      }
    });
    form.append(input, newRole, invite);
    const visibility = node("label", "nt-visibility", "Who can open the link ");
    visibility.append(filterControl("Who can open the link", ws.link_access === "organization" ? "organization" : "invited",
      [["invited", "Only people invited"], ["organization", `Anyone at ${organization.allowedEmailDomain || "your company"} with the link`]],
      (value) => noteChange("share", { link_access: value })));
    sharing.append(peopleList, form, visibility,
      ...(invitationNote ? [node("p", "nt-banner", invitationNote)] : []),
      node("p", "nt-read", "People you invite get an email with a link. Can edit: tick action items and edit the summary. Can view: read only. Link viewers see the summary only. Notes are never shared outside your company."));
  }

  const bar = node("div", "nt-tabbar");
  const tabs = node("div", "nt-tabs"); tabs.setAttribute("role", "tablist");
  const find = node("input", "nt-find"); find.type = "search"; find.id = "note-search"; find.placeholder = "Search this note…"; find.setAttribute("aria-label", "Search this note"); find.value = noteSearch;
  bar.append(tabs, find);
  const panels = {};

  const summary = node("section", "nt-panel"); panels.Summary = summary;
  const recapList = node("ul", "nt-checklist");
  const recap = node("div", "nt-recap");
  if (editingSummary && canEdit) {
    const area = node("textarea", "nt-editor"); area.id = "summary-editor"; area.value = summaryText; area.setAttribute("aria-label", "Summary");
    const buttons = node("div", "nt-actions"), save = node("button", "", "Save summary"), cancel = node("button", "secondary", "Cancel");
    save.type = cancel.type = "button";
    save.addEventListener("click", async () => { editingSummary = false; await noteChange("summary", { text: area.value }); });
    cancel.addEventListener("click", () => { editingSummary = false; render(); });
    buttons.append(save, cancel);
    summary.append(node("p", "nt-read", "Put a section name on its own line, start points with \"-\", and list tasks under \"Action items\". Everyone on this note sees your edit."), area, buttons);
  } else {
    const words = summaryText.split(/\s+/).filter(Boolean).length;
    const info = node("p", "nt-read", words ? `${Math.max(1, Math.round(words / 200))} min read` : "");
    if (edited && !edited.generated) info.append(` · Edited by ${personName(edited.by)}`);
    if (canEdit) {
      const edit = node("button", "nt-text-button", "Edit summary"); edit.type = "button"; edit.addEventListener("click", () => { editingSummary = true; noteTab = "Summary"; render(); });
      info.append(" · ", edit);
      if (edited) { const restore = node("button", "nt-text-button", "Restore original"); restore.type = "button"; restore.addEventListener("click", () => noteChange("summary", { restore: true })); info.append(" · ", restore); }
    }
    if (edited?.generated) info.append(` · Rewritten (${TEMPLATE_NAMES[edited.generated.template] || "Standard"}${edited.generated.language ? `, ${LANGUAGE_NAMES[edited.generated.language] || edited.generated.language}` : ""}${edited.generated.with_my_notes ? ", with my notes" : ""})`);
    summary.append(recap, info);
    if (canEdit && transcriptText) {
      const rewrite = node("div", "nt-rewrite");
      const template = filterControl("Summary style", "standard", Object.entries(TEMPLATE_NAMES), () => {});
      const language = filterControl("Summary language", "", Object.entries(LANGUAGE_NAMES), () => {});
      const mineLabel = node("label", "nt-check"), mine = node("input"); mine.type = "checkbox"; mine.id = "rewrite-with-notes";
      mine.disabled = !(ws?.my_notes || "").trim(); mineLabel.htmlFor = mine.id; mineLabel.append(mine, " Use my notes");
      const go = node("button", "secondary", rewriteBusy ? "Rewriting…" : "Rewrite summary"); go.type = "button"; go.disabled = rewriteBusy;
      go.addEventListener("click", async () => {
        rewriteBusy = true; render();
        await noteChange("regenerate", { template: template.value, language: language.value, include_my_notes: mine.checked });
        rewriteBusy = false; render();
      });
      rewrite.append(template, language, mineLabel, go);
      const options = node("details", "nt-discussion");
      options.append(node("summary", "", "Customize summary"), rewrite);
      options.open = rewriteBusy; summary.append(options);
    }
    if (!blocks.length) summary.append(node("p", "nt-empty", "No summary for this meeting. There may have been no speech to summarise."));

  }

  const added = Array.isArray(ws?.added_tasks) ? ws.added_tasks.filter((task) => task && typeof task.text === "string" && typeof task.id === "string") : [];
  const local = ws ? null : doneTasks(note.id);
  const isDone = (text) => ws ? ws.tasks?.[text]?.done === true : local.has(text);
  const total = tasks.length + added.length;
  const taskName = `Action items${total ? ` (${total})` : ""}`;
  const taskPanel = node("section", "nt-panel"); panels[taskName] = taskPanel;
  if (!total) taskPanel.append(node("p", "nt-empty", "No action items were recorded for this meeting."));
  else {
    const doneCount = tasks.filter(isDone).length + added.filter((task) => task.done).length;
    taskPanel.append(node("p", "nt-read", `${doneCount} of ${total} done. ${ws ? "Everyone on this note sees what is ticked." : "Ticks are saved in this browser only."}`));
    const checklist = node("ul", "nt-checklist");
    const line = (target, key, text, done, who, removable) => {
      const item = node("li"), box = node("input"), label = taskLabel(text);
      box.type = "checkbox"; box.id = `${target === checklist ? "note" : "recap"}-task-${target.children.length}`; box.checked = done; box.disabled = !!ws && !canEdit; label.htmlFor = box.id;
      box.addEventListener("change", () => {
        if (ws) {
          box.disabled = true;
          noteChange("tasks", { task: key, done: box.checked }).finally(() => {
            if (box.isConnected) { box.checked = done; box.disabled = !canEdit; }
          });
        }
        else { if (box.checked) local.add(key); else local.delete(key); saveTasks(note.id, local); render(); }
      });
      item.classList.toggle("done", done); item.append(box, label);
      if (!edited && key === text && recorded?.sources) {
        const matches = recorded.sources.filter(source => source.task === taskParts(text).task.replace(/ \(due: .*\)$/, ""));
        if (matches.length === 1) {
          const source = matches[0];
          const link = node("button", "mp-time", duration(source.start));
          link.type = "button";
          link.title = (source.exact ? "" : "Passage start · ") + source.evidence;
          link.setAttribute("aria-label", "Play commitment at " + link.textContent);
          link.onclick = () => openMeetingPlayer(recorded, source.start);
          item.append(link);
        }
      }
      if (done && who) item.append(node("span", "nt-role", personName(who)));
      if (removable && canEdit) { const remove = node("button", "nt-text-button", "Remove"); remove.type = "button"; remove.addEventListener("click", () => noteChange("tasks", { remove: key })); item.append(remove); }
      target.append(item);
    };
    for (const target of editingSummary ? [checklist] : [checklist, recapList]) {
      for (const task of tasks) line(target, task, task, isDone(task), ws?.tasks?.[task]?.by, false);
      for (const task of added) line(target, task.id, task.text, task.done === true, task.by, target === checklist);
    }
    taskPanel.append(checklist);
  }
  if (canEdit) {
    const form = node("form", "nt-inline-form"), input = node("input"), add = node("button", "secondary", "Add action item");
    input.id = "new-task"; input.maxLength = 500; input.required = true; input.placeholder = "Add an action item"; input.setAttribute("aria-label", "New action item"); add.type = "submit";
    form.addEventListener("submit", (event) => { event.preventDefault(); noteChange("tasks", { add: input.value }); });
    form.append(input, add); taskPanel.append(form);
  }

  if (ws) {
    const mine = node("section", "nt-panel"); panels["My notes"] = mine;
    const area = node("textarea", "nt-editor"); area.id = "my-notes"; area.value = typeof ws.my_notes === "string" ? ws.my_notes : ""; area.placeholder = "Write your own notes on this meeting."; area.setAttribute("aria-label", "My notes");
    const save = node("button", "", "Save my notes"); save.type = "button"; save.addEventListener("click", () => noteChange("notes", { text: area.value }));
    mine.append(node("p", "nt-read", "Only you can see these. They are not included when the note is shared."), area, save);
  }

  if (ws && ws.access !== "organization") { const askTab = node("section", "nt-panel"); panels.Ask = askTab; askTab.append(askPanel(note.id)); }
  const transcript = node("section", "nt-panel"); panels.Transcript = transcript;
  if (recorded) {
    const review = node("button", "secondary mp-review", "Review and correct transcript privately");
    review.type = "button";
    review.onclick = () => openMeetingPlayer(recorded, 0, undefined, true);
    transcript.append(review);
  }
  transcript.append(transcriptBlocks(recorded) || node("p", transcriptText ? "nt-plain" : "nt-empty",
    transcriptText || (ws?.access === "organization" ? "The transcript is available to people invited to this note." : "Transcript unavailable.")));
  const names = Object.keys(panels);
  const applySearch = () => {
    const needle = noteSearch.trim().toLocaleLowerCase(); let hits = 0;
    for (const panel of Object.values(panels)) for (const block of panel.querySelectorAll("p:not(.nt-read):not(.nt-empty), li, h3")) {
      const hit = !needle || block.textContent.toLocaleLowerCase().includes(needle);
      if (needle && hit && block.closest(".nt-discussion")) block.closest(".nt-discussion").open = true;
      block.hidden = !hit && block.tagName !== "H3"; if (hit && needle && !panel.hidden) hits++;
    }
    find.title = needle ? `${hits} matching passages in this tab` : "";
  };
  const show = (name) => {
    noteTab = name.startsWith("Action items") ? "Action items" : name;
    for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== name;
    for (const tab of tabs.children) { const on = tab.textContent === name; tab.classList.toggle("active", on); tab.setAttribute("aria-selected", String(on)); }
    applySearch();
  };
  if (!editingSummary) {
    const cite = transcriptLinks(transcript, passage => {
      noteSearch = find.value = ""; show("Transcript");
      passage.tabIndex = -1; passage.focus({ preventScroll: true }); passage.scrollIntoView({ block: "center" });
    });
    for (const row of recapList.children) cite(row, row.querySelector("label").lastChild.textContent);
    renderRecap(recap, blocks, recapList, people, cite);
  }
  for (const name of names) { const tab = node("button", "nt-tab", name); tab.type = "button"; tab.setAttribute("role", "tab"); tab.addEventListener("click", () => show(name)); tabs.append(tab); }
  find.addEventListener("input", () => { noteSearch = find.value; applySearch(); });
  article.append(back, head, actions, ...(sharing ? [sharing] : []), bar, ...Object.values(panels)); list.append(article);
  show(names.find((name) => name === noteTab || (noteTab === "Action items" && name.startsWith("Action items"))) || "Summary");
}
let upcomingRetry = false;
async function loadUpcoming() {
  if (publicSignup || !validUser(currentUser) || !organization?.meetingServiceURL) return;
  const user = currentUser, uid = user.uid, number = ++upcomingLoadNumber;
  const current = () => number === upcomingLoadNumber && currentUser?.uid === uid && auth.currentUser?.uid === uid;
  upcomingLoading = !upcomingEvents.length;
  try {
    const token = await user.getIdToken();
    if (!current()) return;
    const response = await fetch(organization.meetingServiceURL + "/calendar/meetings", { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (!current()) return;
    upcomingRetry = false;
    upcomingEvents = (Array.isArray(data.meetings) ? data.meetings : []).filter((e) => e && typeof e.title === "string"
      && !Number.isNaN(Date.parse(e.start)) && !Number.isNaN(Date.parse(e.end)) && typeof e.status === "string")
      .map(e => ({ ...e, consent_mode: data.consent_mode }));
    relayMeetingSchedule(uid, data.consent_mode, upcomingEvents);
  } catch {
    if (current()) { upcomingEvents = []; upcomingRetry = true; }
  }
  if (current()) { upcomingLoading = false; upcomingLoaded = true; if (isMeetings() && !selectedNote()) render(); }
}
// Keep the receipt current while the user is attending the call in another tab.
if (!publicSignup && notetaker) {
  const updateActiveMeeting = () => {
    if (!isMeetings() || selectedNote() || !validUser(currentUser)) return;
    const now = Date.now();
    if ((upcomingRetry && !upcomingLoading) || upcomingEvents.some(event => event.status === "recording" || event.recovery_status === "processing"
        || Date.parse(event.start) - 180000 <= now && now < Date.parse(event.end) + 300000)) loadUpcoming();
  };
  setInterval(updateActiveMeeting, 15000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    updateActiveMeeting();
    if (isMeetings() && !isTasks() && !isConnect() && !selectedNote() && !participantLoading
        && !namingFolder && !namingShared && !savingPrompt && !el("ask-home")?.value && !pastFolder) {
      loadParticipantMeetings({ background: true });
    }
  });
}
let audioURL, noteRecording, stopPlayback;
async function playbackRequest(endpoint, options = {}) {
  const user = currentUser;
  const token = await user.getIdToken();
  if (currentUser !== user || auth.currentUser?.uid !== user.uid || options.signal?.aborted) throw new Error();
  return fetch(organization.meetingServiceURL + endpoint, {
    ...options, cache: "no-store", redirect: "error",
    headers: { Authorization: "Bearer " + token, ...(options.body ? { "Content-Type": "application/json" } : {}) },
  });
}
function openMeetingPlayer(recorded, at, kind, review = false) {
  releaseAudio();
  const player = node("dialog", "mp-dialog");
  player.setAttribute("aria-label", note.title + " playback");
  document.body.append(player);
  const dispose = mountPlayback(player, {
    request: playbackRequest, path: "/calendar/meetings/" + encodeURIComponent(recorded.id),
    title: note.title, kind, at, review, close: () => player.close(),
  });
  stopPlayback = () => { dispose(); player.remove(); };
  player.addEventListener("close", () => {
    if (player.isConnected) releaseAudio();
  });
  player.showModal();
}
function openSharedRecording() {
  releaseAudio();
  const host = node("section", "mp-shared");
  const title = sharedClip ? "Meeting clip" : "Shared recording";
  document.title = title + " · Notetaker AI";
  el("view-title").textContent = title;
  document.querySelector(".search").hidden = true;
  document.querySelector(".toolbar").hidden = true;
  el("meeting-description").hidden = true;
  el("recordings").replaceChildren(host);
  if (!/^[a-f0-9]{64}$/.test(sharedClip || sharedMeeting)) {
    message("This recording link is invalid.", true);
    return;
  }
  stopPlayback = mountPlayback(host, {
    request: playbackRequest, title, clipID: sharedClip,
    path: "/calendar/shared/" + encodeURIComponent(sharedMeeting),
  });
}
function releaseAudio() {
  stopPlayback?.();
  stopPlayback = null;
  if (audioURL) URL.revokeObjectURL(audioURL);
  audioURL = null;
}
function audioControl(source) {
  const label = "Play audio";
  const button = node("button", "nt-join", label);
  button.type = "button";
  button.addEventListener("click", async () => {
    const user = currentUser;
    button.disabled = true;
    const check = () => currentUser === user && button.isConnected;
    const get = async path => {
      const token = await user.getIdToken();
      if (!check()) throw new Error();
      const response = await fetch(path, { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
      if (!response.ok) throw new Error();
      return response;
    };
    try {
      const player = node("audio", "nt-player");
      player.controls = true; player.preload = "metadata";
      player.setAttribute("aria-label", "Meeting audio");
      const path = MEETINGS_API + "/" + source.id + "/private";
      const data = source.audio_bytes ? source : (await (await get(path)).json()).meeting;
      if (!data.audio_bytes || data.uploaded !== data.audio_bytes) throw new Error();
      const parts = [];
      for (let offset = 0; offset < data.audio_bytes; offset += 4194304) {
        button.textContent = "Loading audio · " + Math.floor(100 * offset / data.audio_bytes) + "%";
        parts.push(await (await get(path + "/" + parts.length + "?version=" + data.audio_version)).blob());
      }
      if (!check()) return;
      releaseAudio();
      audioURL = URL.createObjectURL(new Blob(parts, { type: "audio/mp4" }));
      player.src = audioURL;
      player.addEventListener("error", () => {
        button.disabled = false; button.textContent = "Audio unavailable · Retry"; player.replaceWith(button);
      });
      player.addEventListener("play", () => {
        document.querySelectorAll(".nt-player").forEach(other => { if (other !== player) other.pause(); });
      });
      button.replaceWith(player);
      player.play().catch(() => {});
    } catch { button.disabled = false; button.textContent = "Audio unavailable · Retry"; }
  });
  return button;
}
async function loadNote() {
  releaseAudio();
  const id = selectedNote(); if (publicSignup || !id || !validUser(currentUser)) return;
  const user = currentUser, uid = user.uid, number = ++noteLoadNumber;
  noteRecording = null;
  note = null; noteError = ""; noteLoading = true; noteTab = "Summary"; noteSearch = ""; editingSummary = false; sharingOpen = false; invitationNote = ""; rewriteBusy = false;
  if (askState.scope) askState = { question: "", answer: null, citations: [], busy: false, error: "", scope: null };
  render();
  const current = () => number === noteLoadNumber && currentUser?.uid === uid && auth.currentUser?.uid === uid && selectedNote() === id;
  try {
    const token = await user.getIdToken(); if (!current()) return;
    const privateCopy = !id.startsWith("reel_");
    const response = await fetch(privateCopy ? `${MEETINGS_API}/${id}/private` : `${DELIVERY_API}/${id}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (response.status === 404 || response.status === 403) { if (current()) { noteLoading = false; noteError = "Meeting notes not found or you don't have access."; render(); } return; }
    if (!response.ok) throw new Error();
    const data = await response.json(); if (!current()) return;
    if (!data.meeting || data.meeting.id !== id || typeof data.meeting.title !== "string") throw new Error();
    note = data.meeting; noteLoading = false; render();
    markReady("reel:note-ready");
    if (!privateCopy && note.workspace?.access !== "organization") {
      const response = await playbackRequest("/calendar/notes/" + id + "/playback").catch(() => null);
      if (!response?.ok || !current()) return;
      const { playback } = await response.json().catch(() => ({}));
      if (current() && playback?.event_id && (playback.video_available || playback.audio_available)) {
        noteRecording = { id: playback.event_id, video_available: playback.video_available, audio_available: playback.audio_available, sources: playback.original_actions || [] };
        render();
      }
    }
  } catch { if (current()) { noteLoading = false; noteError = "Couldn't load meeting notes. Check your connection and click Refresh."; render(); } }
}
async function loadParticipantMeetings({ background = false } = {}) {
  if (publicSignup || !validUser(currentUser)) return;
  const user = currentUser, uid = user.uid, number = ++participantLoadNumber;
  participantLoading = true; participantError = "";
  if (!background) { participantMeetings = []; participantFirstPageReady = false; render(); }
  const current = () => number === participantLoadNumber && currentUser?.uid === uid && auth.currentUser?.uid === uid;
  try {
    const token = await user.getIdToken(); if (!current()) return;
    let cursor = null; const seen = new Set(), results = new Map();
    do {
      const firstPage = cursor === null;
      const url = new URL(DELIVERY_API); url.searchParams.set("limit", "100"); if (cursor !== null) url.searchParams.set("cursor", cursor);
      const page = fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
      const response = await page;
      if (!response.ok) throw new Error();
      const data = await response.json(); if (!current()) return;
      if (!Array.isArray(data.meetings)) throw new Error();
      for (const m of data.meetings) if (m && /^reel_[a-f0-9]{64}$/.test(m.id) && typeof m.title === "string" && typeof m.started_at === "string") results.set(m.id, { ...m, participantNote: true });
      cursor = data.next_cursor;
      if (cursor !== null && (typeof cursor !== "string" || seen.has(cursor))) throw new Error();
      if (cursor !== null) seen.add(cursor);
      if (firstPage && !background) {
        participantFirstPageReady = true;
        if (cursor !== null) { participantMeetings = [...results.values()]; render(); }
        // Keep the first authorized meeting response ahead of ancillary options.
        loadParticipantOptions(token);
      }
    } while (cursor !== null);
    participantLoading = false;
    if (background && (el("ask-home")?.value || namingFolder || namingShared || savingPrompt || pastFolder || selectedNote())) return;
    participantMeetings = [...results.values()]; render();
  } catch { if (current()) { participantLoading = false; if (background) { participantMeetings = []; participantFirstPageReady = false; } participantError = "Couldn't load participant notes. Check your connection and click Refresh."; render(); } }
}
async function loadParticipantOptions(token) {
  const uid = currentUser.uid, account = accountNumber, number = ++participantOptionsLoadNumber;
  const [personal, shared, prompts] = await Promise.all(["folders", "shared-folders", "prompts"].map((path) =>
    fetch(`${organization.deliveryServiceURL}/delivery/${path}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" })
      .then((response) => response.ok ? response.json() : null).catch(() => null)));
  if (account !== accountNumber || number !== participantOptionsLoadNumber || auth.currentUser?.uid !== uid) return;
  if (Array.isArray(personal?.folders)) noteFolders = personal.folders.filter((folder) => folder && typeof folder.id === "string" && typeof folder.name === "string");
  if (Array.isArray(shared?.folders)) sharedFolders = shared.folders;
  if (prompts && Array.isArray(prompts.mine) && Array.isArray(prompts.team)) savedPrompts = prompts;
  if (isMeetings() && !selectedNote() && !isConnect()) render();
}
function validNotionURL(value) {
  try {
    if (typeof value !== "string" || !value.startsWith("https://")) return null;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && /^(?:notion\.so|www\.notion\.so|app\.notion\.com)$/i.test(url.hostname) ? url : null;
  } catch { return null; }
}
async function loadMeetings() {
  if (publicSignup || !validUser(currentUser)) return;
  const user = currentUser, uid = user.uid, number = ++meetingLoadNumber;
  const current = () => number === meetingLoadNumber && currentUser?.uid === uid && auth.currentUser?.uid === uid;
  meetingError = ""; meetingLoading = true;
  if (isMeetings()) renderMeetings();
  try {
    const token = await user.getIdToken();
    if (!current()) return;
    const response = await fetch(MEETINGS_API, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!response.ok) throw new Error(`Request failed (${response.status})`);
    const data = await response.json();
    if (!current()) return;
    meetings = Array.isArray(data.meetings) ? data.meetings.filter((m) => m && typeof m.id === "string" && typeof m.title === "string" && typeof m.started_at === "string") : [];
    meetingShareIDs = new Set(meetings.map((m) => m.share_id).filter((id) => typeof id === "string" && /^[a-z0-9]{16,40}$/.test(id)));
    meetingLoading = false; render();
  } catch (error) {
    if (!current()) return;
    meetingLoading = false; meetings = []; meetingShareIDs = new Set();
    meetingError = `Couldn't load meetings. Check your connection and click Refresh. ${error.message}`;
    render();
  }
}
async function refresh() {
  if (!validUser(currentUser)) return;
  stopListening();
  const number = ++loadNumber, uid = currentUser.uid;
  const current = () => number === loadNumber && currentUser?.uid === uid && auth.currentUser?.uid === uid;
  loadError = ""; organizationError = ""; organizationMessage = ""; organizationReady = false;
  recordingPreferencesReady = false;
  entries = []; preferences = new Map(); folders = [];
  let preferencesLoaded = false, foldersLoaded = false;
  const listeners = [];
  stopListening = () => { listeners.forEach((stop) => stop()); };
  function organizationLoaded() {
    recordingPreferencesReady = preferencesLoaded;
    organizationReady = preferencesLoaded && foldersLoaded;
    renderFolders(); render();
  }
  function libraryFailed(error, organizationRead = false) {
    if (!current()) return;
    ++loadNumber;
    stopListening();
    entries = []; preferences = new Map(); folders = [];
    recordingPreferencesReady = false; organizationReady = false;
    clearPreview(uid); closePlayer(); closeSharedTitleEditor();
    el("refresh").disabled = false; setLoading(false);
    if (organizationRead) organizationError = "Couldn't load library organization. Check your connection and click Refresh.";
    else loadError = "Couldn't load your recordings. Check your connection and click Refresh. " + error.message;
    renderFolders(); render();
  }
  const organizationFailed = error => libraryFailed(error, true);
  el("refresh").disabled = true;
  setLoading(true);
  message("Loading your library…");
  renderFolders(); render();
  try {
    if (!db) {
      const firestore = await recordingSDK ?? await import(FB_CDN + "firebase-firestore.js");
      if (!current()) return;
      const database = firestore.getFirestore(auth.app, CLOUD_CONFIG.firestoreDatabase);
      if (EMU) firestore.connectFirestoreEmulator(database, "127.0.0.1", 8080);
      fs = firestore;
      db = database;
    }
  } catch (error) {
    libraryFailed(error);
    return;
  }
  listeners.push(fs.onSnapshot(fs.collection(db, "users", uid, "recordings"), { includeMetadataChanges: true }, (snapshot) => {
    if (!current() || snapshot.metadata?.fromCache) return;
    entries = snapshot.docs.map((d) => d.data()).filter((r) => /^[a-z0-9]{16,40}$/.test(r.id) && typeof r.title === "string" && !meetingShareIDs.has(r.id))
      .sort((a, b) => createdMillis(b) - createdMillis(a));
    el("refresh").disabled = false;
    setLoading(false);
    render();
  }, libraryFailed));
  listeners.push(fs.onSnapshot(fs.collection(db, "users", uid, "libraryPreferences"), { includeMetadataChanges: true }, (snapshot) => {
    if (!current() || snapshot.metadata?.fromCache) return;
    preferences = new Map(snapshot.docs.map((d) => [d.id, d.data()]));
    preferencesLoaded = true; organizationLoaded();
  }, organizationFailed));
  listeners.push(fs.onSnapshot(fs.collection(db, "users", uid, "libraryFolders"), { includeMetadataChanges: true }, (snapshot) => {
    if (!current() || snapshot.metadata?.fromCache) return;
    folders = snapshot.docs.map((d) => ({ id: d.id, ...d.data() })).filter((f) => typeof f.name === "string").sort((a, b) => a.name.localeCompare(b.name));
    foldersLoaded = true; organizationLoaded();
  }, organizationFailed));
}
window.addEventListener("hashchange", () => {
  releaseAudio();
  if (sharedRecording) {
    const url = new URL(location.href);
    url.searchParams.delete("sharedMeeting");
    url.searchParams.delete("clip");
    location.replace(url.href);
    return;
  }
  updateView();
});
updateView();
el("search").addEventListener("input", render);
el("sort").addEventListener("change", render);
el("new-folder").addEventListener("click", () => { el("folder-form").hidden = false; el("folder-name").focus(); });
el("cancel-folder").addEventListener("click", () => { el("folder-form").hidden = true; el("folder-name").value = ""; el("new-folder").focus(); });
el("folder-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!validUser(currentUser) || !organizationReady || creatingFolder) return;
  const name = el("folder-name").value.trim();
  if (!name || name.length > 80) { organizationError = "Enter a folder name between 1 and 80 characters."; organizationStatus(); return; }
  const uid = currentUser.uid, generation = accountNumber;
  creatingFolder = true; organizationError = ""; organizationMessage = "Creating folder…"; renderFolders(); organizationStatus();
  el("folder-form").querySelector('button[type="submit"]').disabled = true;
  try {
    await fs.addDoc(fs.collection(db, "users", uid, "libraryFolders"), { name, updatedAt: fs.serverTimestamp() });
    if (currentUser?.uid !== uid || generation !== accountNumber) return;
    el("folder-form").hidden = true; el("folder-name").value = ""; organizationMessage = "Folder created.";
  } catch {
    if (currentUser?.uid !== uid || generation !== accountNumber) return;
    organizationError = "Couldn't create the folder. Check your connection and try again.";
  } finally {
    if (currentUser?.uid === uid && generation === accountNumber) {
      creatingFolder = false; el("folder-form").querySelector('button[type="submit"]').disabled = false; renderFolders(); organizationStatus();
    }
  }
});
el("refresh").addEventListener("click", () => {
  if (isCalendar()) calendar?.refresh(true);
  else if (sharedRecording) openSharedRecording();
  else if (selectedNote()) loadNote();
  else if (isMeetings()) { loadMeetings(); loadParticipantMeetings(); loadUpcoming(); }
  else refresh();
});
el("sign-in").addEventListener("click", async () => {
  el("sign-in").disabled = true;
  try {
    await am.signInWithPopup(auth, googleSignInProvider(am));
  } catch (e) { message("Sign-in didn't finish. " + e.message, true); }
  finally { el("sign-in").disabled = false; }
});
el("sign-out").addEventListener("click", async () => {
  if (signingOut) return;
  signingOut = true;
  if (notetaker && hostNotetakerSignIn) recordTeamSignOut();
  try { await am.signOut(auth); }
  catch (e) {
    if (notetaker && hostNotetakerSignIn) clearTeamSignOut();
    message(e.message, true);
  }
  finally { signingOut = false; }
});
try {
  ({ auth, am } = await loadAuth());
  observeReelAccount(am, auth, (user, candidate) => {
    const signedOut = signingOut || !!currentUser;
    ++accountNumber;
    resetTranscriptSearch();
    if (calendar) { calendar.dispose(); calendar = null; }
    el("meeting-calendar-panel").hidden = true;
    closeSharedTitleEditor();
    openManagement.clear();
    stopListening();
    closePlayer();
    if (!publicSignup && notetaker && currentUser?.uid !== user?.uid) relayMeetingSchedule(null, "ask", []);
    if (currentUser && currentUser.uid !== user?.uid) clearPreview(currentUser.uid);
    releaseAudio();
    currentUser = user; ++loadNumber; ++meetingLoadNumber; ++upcomingLoadNumber; upcomingEvents = []; upcomingRetry = false; upcomingLoading = false; upcomingLoaded = false; showAllUpcoming = false; pastPerson = ""; pastRange = "any"; ++participantLoadNumber; ++noteLoadNumber; participantMeetings = []; participantLoading = false; participantFirstPageReady = false; participantError = ""; note = null; noteLoading = false; noteError = ""; loadError = ""; meetingError = ""; entries = []; meetings = []; meetingShareIDs = new Set(); meetingLoading = false; if (user) clearPreview(user.uid); el("recordings").replaceChildren();
    preferences = new Map(); folders = []; recordingPreferencesReady = false; organizationReady = false; organizationError = ""; organizationMessage = ""; pendingOrganization.clear(); creatingFolder = false;
    noteFolders = []; sharedFolders = []; savedPrompts = { mine: [], team: [] }; pastFolder = "";
    el("folder-form").hidden = true; el("folder-name").value = ""; el("folder-form").querySelector('button[type="submit"]').disabled = false; renderFolders(); organizationStatus();
    if (selectedFolder()) { el("view-title").textContent = "Folder"; el("video-tab").textContent = "Folder"; document.title = `Folder · ${productName()}`; }
    const allowed = validUser(user);
    const macWorkspace = document.querySelector("#meeting-actions a[data-mac-app]");
    if (macWorkspace) macWorkspace.href = allowed ? "reel-notetaker://home?connect=1" : "reel-notetaker://home";
    rejectedAccount = !!candidate && !allowed;
    setLoading(allowed && !notetaker);
    el("result-count").parentElement.hidden = !allowed || notetaker;
    el("result-count").textContent = allowed ? "Loading…" : ""; el("search").value = "";
    el("sign-in").hidden = !!candidate; el("sign-out").hidden = !candidate; el("refresh").hidden = !allowed; el("refresh").disabled = false;
    el("search").disabled = !allowed; el("sort").disabled = !allowed; el("account").textContent = user?.email || "";
    if (notetaker && !publicSignup && hostNotetakerSignIn && !candidate) {
      if (sharedRecording && !signedOut) {
        const query = sharedClip ? "?clip=" + sharedClip : "?sharedMeeting=" + sharedMeeting;
        try { sessionStorage.setItem(pendingShareKey, JSON.stringify({ query, expires: Date.now() + 600000 })); }
        catch { /* Session storage may be unavailable. */ }
      }
      const destination = new URL(hostNotetakerSignIn);
      if (signedOut || recentTeamSignOut()) destination.searchParams.set("signed-out", "1");
      else {
        const hash = teamWorkspaceHash(location.hash);
        if (hash) destination.hash = new URLSearchParams({ "team-destination": hash });
      }
      el("sign-in").hidden = true;
      location.replace(destination);
      return;
    }
    if (!allowed) { render(); return; }
    if (notetaker) updateView();
    else { refresh(); loadMeetings(); }
  });
} catch (e) {
  setLoading(false);
  el("result-count").parentElement.hidden = true;
  loadError = "Couldn't connect to Reel. Reload this page to try again. " + e.message;
  render();
}
