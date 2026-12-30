// Calendar and browser-extension meeting controls for the recorder page.
// The module deliberately keeps calendar data in memory only; Firebase tokens are
// obtained from the caller's session and are never persisted or logged.
import * as org from "./organization.js?v=20261202-notetaker-entry";
// Display state from the service receipt. Admission and confirmed capture are separate events.
const statuses = {
  scheduled: "Scheduled", awaiting_consent: "Awaiting your consent", dispatching: "Preparing to join",
  requesting_entry: "Preparing to join", awaiting_admission: "Waiting for host", joined: "Joined · waiting for audio",
  recording: "Recording audio", completed: "Completed", failed: "Capture unavailable",
  declined: "Not recording", cancelled: "Cancelled",
};
const failures = {
  lobby_denied: "Notetaker AI was denied entry", lobby_timeout: "No response from host",
  auth: "Cloud bot couldn’t sign in or verify access", capture_interrupted: "Recording interrupted",
  startup: "Recording could not start",
};
const reasons = {
  user_stopped: "Stopped manually", source_lost: "Lost the meeting source", scheduled_end: "Scheduled recording ended",
  call_ended: "Call ended", meeting_ended: "Call ended", room_empty: "Meeting room was empty",
  meeting_silent: "Meeting was silent", duration_limit: "Recording limit reached",
  permission_revoked: "Recording permission changed", capture_failed: "Capture failed",
};

export function cloudStartDelayed(event, now = Date.now()) {
  if (event.capture_provider !== "cloud" || event.manual_desktop || event.continuation_status
      || !(now - Date.parse(event.start) > 60000 && now < Date.parse(event.end))) return false;
  return ["dispatching", "requesting_entry", "joined", "awaiting_admission"].includes(event.status)
    || event.status === "scheduled" && event.consent_mode === "approved";
}

export function captureAlert(event, now = Date.now()) {
  return cloudStartDelayed(event, now) || event.capture_stale === true || event.audio_warning === "prolonged_silence"
    || event.status === "failed" || ["source_lost", "permission_revoked", "capture_failed"].includes(event.stop_reason);
}

export function meetingStatus(event, now = Date.now()) {
  if (event.capture_stale === true) return "Recording status unconfirmed";
  if (event.audio_warning === "prolonged_silence") return "No sound detected";
  if (["source_lost", "permission_revoked", "capture_failed"].includes(event.stop_reason)) return "Recording interrupted";
  if (event.manual_desktop && event.status === "awaiting_consent") return "Bot off · start recording manually";
  if (event.continuation_status === "begun") return "Local recorder in use";
  if (event.continuation_status === "released") return "Local session ended";
  if (event.status === "failed") return failures[event.failure_category] || statuses.failed;
  if (cloudStartDelayed(event, now) && event.status !== "awaiting_admission") return "Recording start delayed";
  if (event.status === "completed" && event.capture_provider === "desktop" && Date.parse(event.end) > now) return "Notes stopped";
  if (event.status === "recording" && event.capture_video) return "Recording video and audio";
  return statuses[event.status] || "Status unavailable";
}

export function canRequestLiveNotetaker(event, now = Date.now()) {
  return /^[a-f0-9]{64}$/.test(event.id) && event.capture_provider === "cloud" && !event.manual_desktop
    && event.status === "awaiting_consent" && event.consent_mode !== "approved"
    && Date.parse(event.start) <= now && Date.parse(event.end) > now;
}

export function recordingCopyStatus(copy) {
  if (!copy) return "";
  const count = copy.delivered_count;
  const messages = [];
  if (Number.isSafeInteger(count) && count > 0) {
    messages.push(`Recording shared with ${count} ${count === 1 ? "attendee" : "attendees"}.`);
  }
  const unknown = copy.unidentified_endpoint_count;
  const refused = copy.refused_count;
  if (Number.isSafeInteger(unknown) && unknown > 0) {
    messages.push(`Meet provided no verified email for ${unknown} ${unknown === 1 ? "connection" : "connections"}. Sharing requires a verified address.`);
  }
  if (Number.isSafeInteger(refused) && refused > 0) {
    messages.push(`Drive could not grant access to ${refused} ${refused === 1 ? "attendee" : "attendees"}.`);
  }
  if (copy.unresolved_count > 0 && unknown == null && refused == null) {
    messages.push("Some sharing details are unconfirmed.");
  }
  if (messages.length) return messages.join(" ");
  if (copy.retryable) return "Checking attendance before sharing the recording.";
  if (copy.status === "no_verified_attendees") return "No attendee email addresses could be verified for this recording.";
  if (["attendance_unavailable", "delivery_unavailable", "media_unavailable"].includes(copy.status))
    return "The recording could not be shared with attendees.";
  return "";
}

export function stopExplanation(event, now = Date.now()) {
  if (event.capture_stale === true) return "No recorder update for 90 seconds. Check whether recording is still active.";
  if (event.audio_warning === "prolonged_silence") return "No audio for 90 seconds. Check that the bot is still in your meeting.";
  if (cloudStartDelayed(event, now)) return event.status === "awaiting_admission"
    ? "Recording hasn’t started within a minute of the meeting start. The bot is waiting for the host to admit it."
    : "Recording hasn’t started within a minute of the meeting start. Check whether the bot is in the call.";
  if (["lobby_denied", "lobby_timeout"].includes(event.failure_category)) return "The bot isn’t recording. You can start a separate recording with permission.";
  if (event.status === "failed" && event.failure_category === "auth" && !event.continuation_status) {
    return event.local_fallback_allowed === false ? "Ask your workspace admin to check access with the meeting provider."
      : "Ask your workspace admin to check the bot account. With everyone’s permission, you can record separately.";
  }
  if (event.status === "failed" && event.failure_category === "capture_interrupted") {
    const detail = "Recording was interrupted. Only part of the meeting may have been saved.";
    return event.local_fallback_allowed === true ? detail + " With everyone’s permission, you can record separately." : detail;
  }
  if (event.status === "failed" && event.failure_category === "startup" && event.local_fallback_allowed === true)
    return "The bot couldn’t start recording. With everyone’s permission, you can record separately.";
  const reason = event.continuation_stop_reason || event.stop_reason;
  return ["completed", "failed"].includes(event.status) && Object.hasOwn(reasons, reason) ? reasons[reason] : "";
}

export function recoveryAction(event, { mac, windows }, now = Date.now()) {
  if (event.continuation_status === "begun") return null;
  if (!(Date.parse(event.start) <= now && now < Date.parse(event.end))) return null;
  if (event.status === "failed" && event.local_fallback_allowed === true && event.capture_provider === "cloud"
      && ["auth", "startup", "capture_interrupted"].includes(event.failure_category) && /^[0-9a-f]{64}$/.test(event.id)) {
    return (mac || windows) ? { label: mac ? "Record privately on this Mac" : "Record privately on this PC",
      url: "reel-notetaker://record-open-call?id=" + event.id } : null;
  }
  if (event.status === "failed" && event.failure_category === "auth" && event.local_fallback_allowed === undefined && !event.continuation_status
      && event.capture_provider === "cloud" && /^[0-9a-f]{64}$/.test(event.id)) {
    return { label: "Record without bot", url: org.meetingCaptureURL?.() || WEB_BASE + "/record?mode=meeting" };
  }
  const canResume = mac || (windows && ["google_meet", "teams"].includes(event.meeting_platform));
  if (canResume && event.capture_provider === "desktop" && event.status === "completed" && /^[0-9a-f]{64}$/.test(event.id)) {
    return { label: windows ? "Resume notes on this PC" : "Resume notes", url: "reel-notetaker://resume-meeting?id=" + event.id };
  }
  if (event.status !== "failed" || !["lobby_denied", "lobby_timeout"].includes(event.failure_category)) return null;
  if ((mac || windows) && /^[0-9a-f]{64}$/.test(event.id)) {
    return { label: mac ? "Take notes on this Mac" : "Take notes on this PC",
      url: "reel-notetaker://record-open-call?id=" + event.id };
  }
  return null;
}

const { organization } = org;
const publicSignup = org.publicSignup ?? false;
const API = organization?.meetingServiceURL;
const WEB_BASE = organization?.webBase || location.origin;
const manualCapture = () => esc(org.meetingCaptureURL?.() || WEB_BASE + "/record?mode=meeting");
const RECOVERY_STATUSES = {
  processing: "Transcribing the partial recording privately. Only you can access the recovered files.",
  recovered: "Private partial transcript and available notes are ready for download. They haven’t been shared.",
  no_speech: "No speech was found in the partial recording.",
  review_required: "Review the partial transcript before using it.",
  transcript_too_long: "The partial transcript is too long to summarize. Download it below if available.",
  audio_unavailable: "Audio from the partial recording could not be transcribed.",
};
export function recoveryExplanation(event) {
  return event.status === "failed" && Object.hasOwn(RECOVERY_STATUSES, event.recovery_status)
    ? RECOVERY_STATUSES[event.recovery_status] : "";
}
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));
const dateText = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Time unavailable" : date.toLocaleString();
};


function meetingURLAllowed(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" || url.hash) return false;
    const host = url.hostname.toLowerCase();
    if (host === "meet.google.com") return /^\/(?:[a-z]{3}-[a-z]{4}-[a-z]{3}|meet\/[A-Za-z0-9_-]{3,})\/?$/i.test(url.pathname);
    if (host === "zoom.us" || host.endsWith(".zoom.us")) return /^\/j\/\d{9,11}\/?$/.test(url.pathname) || /^\/wc\/\d{9,11}\/join\/?$/.test(url.pathname);
    if (host === "teams.microsoft.com") return /^\/l\/meetup-join\/[A-Za-z0-9%._~-]+\/\d+\/?$/.test(url.pathname) || /^\/meet\/\d+\/?$/.test(url.pathname);
    if (host === "teams.live.com") return /^\/meet\/\d+\/?$/.test(url.pathname);
  } catch {}
  return false;
}

function cloudProviderForURL(value, capability) {
  if (!meetingURLAllowed(value) || !Array.isArray(capability?.cloud_providers)) return null;
  const host = new URL(value).hostname;
  const provider = host === "meet.google.com" ? "google_meet"
    : host === "teams.microsoft.com" || host === "teams.live.com" ? "teams" : null;
  return provider && capability.cloud_providers.includes(provider) ? provider : null;
}

function readFragmentRequest(compact) {
  const match = location.hash.match(/(?:^#|&)meeting-request=([^&]*)/);
  if (!match) return null;
  let request = null;
  try {
    const raw = decodeURIComponent(match[1]);
    try { request = JSON.parse(raw); } catch { request = { url: raw }; }
  } catch {}
  // Do not leave a join URL in browser history or the address bar.
  try { history.replaceState(history.state, "", location.pathname + location.search + (compact ? "#calendar" : "")); } catch {}
  if (!request || typeof request.url !== "string" || !meetingURLAllowed(request.url)) return null;
  return { url: request.url, title: typeof request.title === "string" ? request.title.slice(0, 180) : "" };
}

export function relayMeetingSchedule(uid, mode, events) {
  if (publicSignup || !["approved", "ask"].includes(mode)) return;
  const schedule = events.map(({id, title, start, end, status, room_key, failure_category, failed_at, continuation_status,
    capture_provider, local_fallback_allowed, capture_stale, audio_warning}) =>
    ({id, title, start, end, status, room_key, failure_category, failed_at, continuation_status,
      capture_provider, local_fallback_allowed, capture_stale, audio_warning}));
  window.postMessage({type: "REEL_MEETING_SCHEDULE", uid, consent_mode: mode, events: schedule}, location.origin);
}

export function mountMeetingCalendar({ container, session, onError, onSelectionChange, calendarResult, compact = false } = {}) {
  if (!container || typeof session !== "function") throw new TypeError("container and session are required");
  const state = { uid: null, config: null, events: [], history: [], cursor: null, firstHistoryCursor: null, loadedHistory: false, due: [], capabilities: null, busy: false, error: "", download: null, browserRequest: null, disposed: false, picker: null };
  let pollTimer = null;
  let refreshNumber = 0, refreshing = false;
  let focusedMeeting = null;
  let calendarNotice = calendarResult === "connected" ? "Google Calendar connected. Choose which calendars Reel can read."
    : calendarResult === "error" ? "Google Calendar connection did not finish. Try connecting again." : "";

  container.innerHTML = `
    <section class="mc-card" aria-labelledby="mc-heading">
      <div class="mc-heading"><div><h2 id="mc-heading">Meeting calendar</h2><p class="mc-subtitle">Connect Google Calendar to request meeting entry.</p></div><span class="mc-live" data-live></span></div>
      <p class="mc-message" data-message role="status" aria-live="polite">Loading your calendar…</p>
      <div class="mc-browser-request" data-browser hidden></div>
      <div class="mc-capabilities" data-capabilities></div>
      <div class="mc-connect" data-connect></div>
      <div class="mc-settings" data-settings></div>
      <div class="mc-events" data-events></div>
      <details class="mc-note" data-extension-note><summary>Detect meetings in Chrome or Edge</summary><p><a href="${esc(WEB_BASE)}/downloads/reel-meeting-prompt-0.2.8.zip" download>Download the meeting prompt extension</a>. Unzip it, open chrome://extensions or edge://extensions, turn on Developer mode, choose Load unpacked, and select the unzipped folder. On a meeting preview page, choose Ask to join, then confirm recording permission.</p></details>
      <p class="mc-note" data-cloud-note>The cloud note taker can work while this computer is closed after you grant standing consent. Google Calendar is the only server calendar supported here. Outlook and Apple Calendar connections are available through Reel for Mac.</p>
    </section>`;

  const q = (selector) => container.querySelector(selector);
  const notifyError = (error) => {
    const message = error instanceof Error ? error.message : String(error || "Request failed");
    const changed = state.error !== message;
    state.error = message;
    if (changed && typeof onError === "function") onError(error);
    render();
  };
  async function currentSession(expectedUid) {
    const current = await session();
    if (!current?.uid) {
      if (state.uid) clearForAccountChange(null);
      return null;
    }
    if (expectedUid && current.uid !== expectedUid) {
      if (state.uid !== current.uid) clearForAccountChange(current.uid);
      return null;
    }
    if (state.uid && current.uid !== state.uid) clearForAccountChange(current.uid);
    if (!state.uid) state.uid = current.uid;
    return current;
  }
  function relaySchedule() {
    relayMeetingSchedule(state.uid, state.config?.consent_mode || "ask", state.events);
  }
  function clearForAccountChange(uid = null) {
    focusedMeeting = null;
    state.uid = uid;
    state.history = [];
    state.cursor = null;
    state.firstHistoryCursor = null;
    state.loadedHistory = false;
    state.config = null; state.events = []; state.due = []; state.capabilities = null;
    state.dueLoading = false;
    state.error = ""; state.busy = false; state.download = null; state.picker = null;
    relaySchedule();
    for (const element of container.querySelectorAll('input[type="checkbox"]')) element.checked = false;
  }
  async function request(path, method = "GET", body, expectedUid) {
    const current = await currentSession(expectedUid);
    if (!current || state.disposed) throw new Error("Sign in to use meeting calendar.");
    const token = await current.getIdToken();
    // Re-check after token retrieval so a pending request never crosses accounts.
    const latest = await session();
    if (state.disposed || !latest?.uid || latest.uid !== current.uid || current.isCurrent?.() === false) {
      throw new Error("Your signed-in account changed. Refreshing calendar data.");
    }
    const response = await fetch(API + path, {
      method, redirect: "error", cache: "no-store",
      headers: { Authorization: "Bearer " + token, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(25000),
    });
    let data = {};
    if (response.status !== 204) {
      try { data = await response.json(); } catch {}
    }
    const after = await session();
    if (!after?.uid || after.uid !== current.uid || current.isCurrent?.() === false) {
      throw new Error("Your signed-in account changed. Refreshing calendar data.");
    }
    if (!response.ok) throw new Error(data.error || data.message || `Meeting service returned ${response.status}`);
    return data;
  }

  function render() {
    if (state.disposed) return;
    const recoveryTarget = compact ? /^#calendar-recovery=([a-f0-9]{64})$/.exec(location.hash)?.[1] : null;
    const targetId = recoveryTarget || (compact ? /^#calendar-meeting=([a-f0-9]{64})$/.exec(location.hash)?.[1] : null);
    if (focusedMeeting !== targetId) focusedMeeting = null;
    const activeControl = document.activeElement;
    const activeAction = targetId && activeControl.dataset.id === targetId ? activeControl.dataset.action : null;
    const keepAttestationFocus = targetId && activeControl.dataset.attest === targetId;
    const consentKey = JSON.stringify([state.uid, state.config?.enabled, state.config?.scope_revision, state.config?.consent_mode]);
    const wasOpen = !!container.querySelector("details.mc-recent[open]");
    const savedInputs = [...container.querySelectorAll('input[type="checkbox"]:not([data-calendar-choice]),select')]
      .filter(el => consentKey === state.renderedConsentKey || !["consent", "standing-attest"].includes(el.dataset.field))
      .map(el => ({
      selector: el.id ? '#' + CSS.escape(el.id) : el.dataset.attest ? '[data-attest="' + CSS.escape(el.dataset.attest) + '"]' : '[data-field="' + el.dataset.field + '"]',
      checked: el.checked, value: el.value,
    }));
    state.renderedConsentKey = consentKey;
    const capability = state.capabilities || {};
    const calendarAvailable = capability.calendar === true;
    const calendarOAuth = publicSignup && capability.calendar_oauth === true;
    const calendarAuthorized = calendarOAuth && capability.calendar_authorized === true;
    const canSelectCalendars = calendarAvailable && (!publicSignup || calendarAuthorized);
    const botAvailable = capability.bot === true;
    const desktop = capability.provider === "desktop";
    const cloudNames = [["teams", "Teams"], ["google_meet", "Google Meet"]]
      .filter(([provider]) => Array.isArray(capability.cloud_providers) && capability.cloud_providers.includes(provider)).map(([, name]) => name);
    const hybridCloud = cloudNames.length > 0;
    const platform = String(capability.platform || navigator.platform || "").toLowerCase();
    const isMac = /mac|darwin/.test(platform) && !(navigator.maxTouchPoints > 1);
    const isWindows = /^win/.test(platform);
    const localJoiningHelp = isWindows
      ? "To join eligible meetings automatically on Windows, open Reel Companion from Start, connect Google Calendar and turn on automatic joining. Keep the app open and this computer awake. You can still record manually in the browser."
      : isMac ? "Start a recording on your Mac only when you want to record without a bot."
      : "To record a meeting from this browser, open the meeting and capture it manually.";
    q(".mc-subtitle").textContent = publicSignup ? "Connect Google Calendar to find meetings and access your private notes."
      : "Choose which Google calendars to use for meetings and recaps.";
    const hasCapabilities = Boolean(state.uid && state.capabilities);
    q("[data-live]").hidden = !hasCapabilities;
    q("[data-extension-note]").hidden = !hasCapabilities || publicSignup || desktop;
    q("[data-cloud-note]").hidden = !hasCapabilities || (desktop && !hybridCloud);
    q("[data-cloud-note]").textContent = publicSignup
      ? "Connecting Calendar lets Reel read your selected calendars. You choose whether Reel may join and record meetings."
      : desktop && hybridCloud
      ? `${cloudNames.join(" and ")} cloud note taker can join eligible meetings from your connected Google Calendar while this computer is closed, after participant consent. Cloud browser requests must match a connected calendar occurrence. For other eligible meetings, use Notetaker AI on Mac or Reel Companion on Windows. Outlook and Apple Calendar connections are available through Reel for Mac.`
      : "The cloud note taker can work while this computer is closed after you grant standing consent. Google Calendar is the only server calendar supported here. Outlook and Apple Calendar connections are available through Reel for Mac.";
    q("[data-live]").textContent = document.hidden ? "Paused while page is hidden" : state.busy ? "Working…" : "Live status";
    q("[data-message]").textContent = state.error || (!state.uid ? "Sign in to view or connect a calendar."
      : calendarResult === "connected" && !calendarAuthorized ? "" : calendarNotice);
    q("[data-message]").classList.toggle("is-error", !!state.error);
    if (!state.error && state.download && state.download.expiresAt > Date.now()) {
      const link = document.createElement('a'); link.href = state.download.url; link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open download (available for five minutes)';
      q('[data-message]').replaceChildren(link);
    }

    q("[data-capabilities]").innerHTML = !hasCapabilities ? "" : [
      !calendarAvailable && !calendarOAuth ? `<p class="mc-unavailable">Google Calendar connection is not available right now.</p>` : "",
      desktop && !publicSignup ? `<p class="mc-note">${localJoiningHelp}</p>` : !botAvailable && (!publicSignup || calendarAuthorized) ? `<p class="mc-unavailable">Cloud meeting entry is not available right now.</p>` : "",
    ].join("");

    const connected = !!state.config?.enabled;
    const picker = state.picker;
    const ready = state.uid && !state.busy;
    const count = state.config?.calendar_ids?.length || 0;
    const connectGoogle = `<button type="button" class="mc-primary" data-action="calendar-oauth" ${!ready ? "disabled" : ""}>${connected || calendarAuthorized ? "Reconnect Google Calendar" : "Connect Google Calendar"}</button>`;
    const disconnectGoogle = `<button type="button" data-action="disconnect" ${!ready ? "disabled" : ""}>Disconnect calendar</button>`;
    q("[data-connect]").innerHTML = calendarOAuth && !calendarAuthorized
      ? connectGoogle + (connected ? disconnectGoogle : "") : !canSelectCalendars ? "" : picker ? `
      <fieldset class="mc-calendar-choices" ${state.busy ? "disabled" : ""}>
        <legend>Google calendars</legend>
        ${picker.sources.map(({id, title, primary}) => `<label class="mc-check"><input type="checkbox" data-calendar-choice value="${esc(id)}" ${picker.selected.has(id) ? "checked" : ""}>${esc(title)}${primary ? (publicSignup ? " (primary)" : " (work primary)") : ""}</label>`).join("") || '<p class="mc-note">No Google calendars are available to this account.</p>'}
        ${picker.unavailable ? '<p class="mc-note">Some saved calendars are unavailable. Saving replaces them with your current choices.</p>' : ""}
        <div class="mc-actions"><button type="button" class="mc-primary" data-action="save-calendars" ${!picker.selected.size || picker.selected.size > 25 ? "disabled" : ""}>Save selected calendars</button><button type="button" data-action="cancel-calendars">Cancel</button></div>
      </fieldset>` : `
      ${connected ? `<p class="mc-connected">${count} Google ${count === 1 ? "calendar" : "calendars"} selected</p>` : ""}
      <button type="button" class="mc-primary" data-action="choose-calendars" ${!ready ? "disabled" : ""}>${connected ? "Change calendars" : "Choose Google calendars"}</button>
      ${calendarAuthorized && !connected ? connectGoogle + disconnectGoogle : ""}`;
    if (publicSignup && calendarOAuth) {
      q("[data-connect]").insertAdjacentHTML("beforeend", `<p class="mc-note mc-calendar-privacy">Reel reads only calendars you select and uses event titles, times, links, and attendee details to find and manage meetings. Your Calendar token is encrypted, and event history is stored with your private account. If you choose cloud transcription, OpenAI receives recording audio; if you choose an AI summary, OpenAI receives the transcript, title, and attendee email addresses and names when available. Google Calendar data is not used for ads or generalized AI training. <a href="https://www.rocketshiphq.com/reel-privacy-policy/">Google Calendar privacy details</a> · <a href="https://myaccount.google.com/permissions">Revoke Google access</a>.</p>`);
    }

    const mode = state.config?.consent_mode === "approved" ? "approved" : "ask";
    const cloudCalendar = !desktop || hybridCloud;
    q("[data-settings]").innerHTML = connected && canSelectCalendars ? !cloudCalendar ? `
      <div class="mc-consent-controls"><button type="button" data-action="sync" ${state.busy ? "disabled" : ""}>Sync calendar</button><button type="button" data-action="disconnect" ${state.busy ? "disabled" : ""}>Disconnect calendar</button></div>` : `
      <div class="mc-consent-controls">
        <label class="mc-select-label" for="mc-consent-mode">How Notetaker joins meetings</label>
        <select id="mc-consent-mode" data-field="consent" ${state.busy ? "disabled" : ""}>
          <option value="ask" ${mode === "ask" ? "selected" : ""}>Ask me for each meeting</option>
          <option value="approved" ${mode === "approved" ? "selected" : ""}>Send the bot to eligible meetings automatically</option>
        </select>
        <label class="mc-check"><input type="checkbox" data-field="standing-attest" ${state.busy ? "disabled" : ""}> I confirm participants have agreed to recordings started automatically.</label>
        <button type="button" data-action="save-consent" ${state.busy ? "disabled" : ""}>Save consent setting</button>
        <button type="button" data-action="sync" ${state.busy ? "disabled" : ""}>Sync calendar</button>
        ${calendarAuthorized ? connectGoogle : ""}
        <button type="button" data-action="disconnect" ${state.busy ? "disabled" : ""}>Disconnect calendar</button>
      </div>` : "";

    const events = [...state.events, ...state.history.filter(item => !state.events.some(event => event.id === item.id))];
    const dueById = new Map((state.due || []).map((event) => [event.id, event]));
    let rows = [...events];
    for (const due of state.due || []) if (!rows.some((event) => event.id === due.id)) rows.push(due);
    // Compact: this screen holds settings; meetings themselves live on the Meetings page.
    // Keep only the last two weeks of real recordings, newest first, behind a fold.
    const now = Date.now();
    rows = rows.map(event => ({ ...event, consent_mode: event.consent_mode ?? state.config?.consent_mode }));
    if (compact) rows = rows.filter((event) => event.status !== "cancelled" && Date.parse(event.start) > now - 14 * 864e5
      && (Date.parse(event.start) <= now || event.can_choose_video)).sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    if (!rows.length) {
      const emptyText = state.dueLoading ? "Loading your meetings…" : !hasCapabilities || (publicSignup && !connected) ? "" : "No calendar meetings to show. Sync to refresh.";
      q("[data-events]").innerHTML = emptyText ? `<p class="mc-empty">${emptyText}</p>` : "";
    }
    else {
      const renderEvent = (event) => {
        const failed = event.status === "failed";
        const recoveryStatus = recoveryExplanation(event);
        const recovery = failed && event.recovery_available === true && event.recovery_status !== "processing"
          ? `<button type="button" data-action="recover" data-id="${esc(event.id)}" ${state.busy ? "disabled" : ""}>Transcribe partial recording</button>` : "";
        const downloads = [event.audio_available ? 'audio' : null, event.video_available ? 'video' : null, event.transcript_available ? 'transcript' : null,
          (failed && event.recovery_summary_available === true || publicSignup && event.summary_available === true) ? 'summary' : null].filter(Boolean)
          .map(kind => `<button type="button" data-action="download-${kind}" data-id="${esc(event.id)}" ${state.busy ? 'disabled' : ''}>Download ${failed ? "partial " : ""}${kind === "summary" ? "notes" : kind}</button>`).join('');
        const notion = failed || publicSignup ? "" : event.notion_url && /^https:\/\/(?:www\.)?notion\.so\//i.test(event.notion_url)
          ? `<a href="${esc(event.notion_url)}" target="_blank" rel="noopener">Open Notion notes</a>`
          : event.transcript_available ? `<button type="button" data-action="retry-notion" data-id="${esc(event.id)}" ${state.busy ? 'disabled' : ''}>Send notes to Notion</button>` : '';
        const cloudEvent = event.capture_provider === "cloud";
        const eventDesktop = desktop && !cloudEvent;
        const actionable = !event.manual_desktop && (!publicSignup || calendarAuthorized) && dueById.has(event.id) && event.status === "awaiting_consent" && (cloudEvent ? (botAvailable || hybridCloud) : (!desktop && botAvailable));
        const desktopJoin = eventDesktop && !["completed","failed","cancelled","declined"].includes(event.status) && isMac && /^[a-f0-9]{64}$/i.test(String(event.id || ""))
          ? `<a class="mc-primary" href="reel-notetaker://join-meeting?id=${encodeURIComponent(event.id)}">Open Notetaker AI for Mac</a>`
          : eventDesktop && !["completed","failed","cancelled","declined"].includes(event.status) && !isMac ? `<a href="${manualCapture()}">Record in browser</a>` : "";
        const action = recoveryAction(event, {mac: isMac, windows: isWindows});
        const localAction = action ? `<a class="mc-primary" href="${esc(action.url)}">${esc(action.label)}</a>` : "";
        const videoChoice = event.can_choose_video && event.status === "scheduled"
          ? `<button type="button" data-action="${event.capture_video ? "audio-only" : "include-video"}" data-id="${esc(event.id)}" ${state.busy ? "disabled" : ""}>${event.capture_video ? "Switch to audio only" : "Include video"}</button>` : "";
        const copyStatus = [
          videoChoice ? (event.capture_video ? "Video and audio scheduled." : "Audio only scheduled.") : "",
          event.video_missing ? "Audio saved. The requested video is unavailable." : "",
          recordingCopyStatus(event.attendee_copy),
        ].filter(Boolean).join(" ");
        const detailText = stopExplanation(event, now) || (event.notion_status === "calendar_selection_required" ? event.detail : "");
        const alert = captureAlert(event, now);
        const detail = detailText ? `<span class="mc-status${alert ? " mc-status-failed" : ""}"${alert ? ' role="alert"' : ""}>${esc(detailText)}</span>` : "";
        return `<li class="mc-event" data-event-id="${esc(event.id)}" tabindex="-1"><div class="mc-event-copy"><strong>${esc(event.title || "Untitled meeting")}</strong><time>${esc(dateText(event.start))}</time><span class="mc-status mc-status-${esc(alert ? "failed" : event.status || "unknown")}">${esc(meetingStatus(event, now))}</span>${detail}${copyStatus ? `<span class="mc-status">${esc(copyStatus)}</span>` : ""}${recoveryStatus ? `<span class="mc-status">${esc(recoveryStatus)}</span>` : ""}<div class="mc-actions">${videoChoice}${downloads}${recovery}${notion}${localAction}${desktopJoin}</div></div>${actionable ? `<div class="mc-event-actions"><label class="mc-check"><input type="checkbox" data-attest="${esc(event.id)}"> I confirm participants agreed to recording</label><button type="button" data-action="approve" data-id="${esc(event.id)}" ${state.busy ? "disabled" : ""}>Approve and join</button><button type="button" data-action="decline" data-id="${esc(event.id)}" ${state.busy ? "disabled" : ""}>Decline</button></div>` : ""}</li>`;
      };
      const alerts = compact ? rows.filter(event => captureAlert(event, now) && (Date.parse(event.end) > now || event.status === "recording")) : [];
      const upcoming = compact ? rows.filter(event => event.can_choose_video && Date.parse(event.start) > now && !alerts.includes(event)).reverse() : [];
      const recent = rows.filter(event => !alerts.includes(event) && !upcoming.includes(event));
      const list = events => `<ul class="mc-list">${events.map(renderEvent).join("")}</ul>`;
      const activeAlerts = alerts.length ? `<h3>Meetings needing attention</h3>${list(alerts)}` : "";
      const videoSettings = upcoming.length ? `<h3>Upcoming recordings</h3>${list(upcoming)}` : "";
      const foldedRecent = recent.length ? `<details class="mc-recent"><summary>Recordings from the last two weeks (${recent.length}): downloads, Notion and recovery</summary>${list(recent)}</details>` : "";
      const recentMeetings = compact ? foldedRecent : `<h3>Meetings</h3>${list(recent)}`;
      q("[data-events]").innerHTML = `${activeAlerts}${videoSettings}${recentMeetings}${state.cursor ? `<button type="button" data-action="earlier-recordings" ${state.busy ? "disabled" : ""}>Earlier recordings</button>` : ""}`;
    }

    const browserHost = q("[data-browser]");
    if (state.browserRequest) {
      browserHost.hidden = false;
      const cloudRequest = cloudProviderForURL(state.browserRequest.url, capability);
      const cloudRequestName = cloudRequest === "google_meet" ? "Google Meet" : "Teams";
      browserHost.innerHTML = desktop && !cloudRequest ? `<div class="mc-browser-card"><strong>Meeting requested by the browser</strong><p>${esc(state.browserRequest.title || "A supported meeting")}</p><p>${isMac ? "Continue in Notetaker AI for Mac." : "Open the browser recorder and choose the meeting tab when prompted."}</p><a href="${isMac ? `reel-notetaker://meeting-link?url=${encodeURIComponent(state.browserRequest.url)}` : `${manualCapture()}`}">${isMac ? "Open Notetaker AI for Mac" : "Record in browser"}</a> <button type="button" data-action="browser-dismiss">Dismiss</button></div>` : `<div class="mc-browser-card"><strong>Meeting requested by the browser extension</strong><p>${esc(state.browserRequest.title || "A supported meeting")}</p><p>${cloudRequest ? "This request must match an eligible meeting in your connected Google Calendar. Reel will not open this link." : "Reel will ask the meeting provider to admit its note taker. This page will not open the meeting link."}</p><label class="mc-check"><input type="checkbox" data-field="browser-attest"> I confirm the participants have agreed to recording this meeting.</label><div class="mc-actions"><button type="button" data-action="browser-join" ${!state.uid || state.busy || !(botAvailable || cloudRequest) ? "disabled" : ""}>${cloudRequest ? `Consent and request ${cloudRequestName} entry` : "Consent and request entry"}</button><button type="button" data-action="browser-dismiss" ${state.busy ? "disabled" : ""}>Dismiss</button></div></div>`;
    } else { browserHost.hidden = true; browserHost.innerHTML = ""; }
    if (compact && (wasOpen || recoveryTarget)) { const fold = q("details.mc-recent"); if (fold) fold.open = true; }
    for (const input of savedInputs) {
      const element = q(input.selector);
      if (!element) continue;
      if (element.type === 'checkbox') element.checked = input.checked;
      else if (element.tagName === 'SELECT') element.value = input.value;
    }
    if (targetId && state.capabilities) {
      const target = rows.find(event => event.id === targetId);
      const checkbox = q(`[data-attest="${targetId}"]`);
      if (recoveryTarget && target?.status === "failed") {
        const row = q(`[data-event-id="${targetId}"]`);
        if (focusedMeeting !== targetId && row) {
          row.focus();
          focusedMeeting = targetId;
        } else if (activeAction) q(`[data-id="${targetId}"][data-action="${CSS.escape(activeAction)}"]`)?.focus({ preventScroll: true });
      } else if (checkbox && target && canRequestLiveNotetaker(target, now) && state.config?.enabled && state.config?.consent_mode === "ask") {
        if (focusedMeeting !== targetId) {
          checkbox.closest("details").open = true;
          checkbox.focus();
          focusedMeeting = targetId;
        } else if (keepAttestationFocus) checkbox.focus({ preventScroll: true });
        else if (activeAction) q(`[data-id="${targetId}"][data-action="${CSS.escape(activeAction)}"]`)?.focus({ preventScroll: true });
      } else if (!focusedMeeting && !state.error && !state.dueLoading) {
        q("[data-message]").textContent = recoveryTarget ? "This private recording is unavailable." : "This meeting is no longer available to add Notetaker.";
      }
    }
  }

  async function refresh(force = false) {
    if (state.disposed || document.hidden || ((state.busy || refreshing) && !force)) return;
    const number = ++refreshNumber;
    const latest = () => number === refreshNumber && !state.disposed;
    refreshing = true;
    try {
      const current = await currentSession();
      if (!latest()) return;
      if (!current) { state.uid = null; state.config = null; state.events = []; state.due = []; state.capabilities = null; render(); return; }
      const uid = current.uid;
      const active = () => latest() && state.uid === uid && current.isCurrent?.() !== false;
      const firstTeamLoad = !publicSignup && !state.capabilities;
      const settingsRequest = request("/calendar/settings", "GET", undefined, uid);
      const dueRequest = publicSignup ? null : request("/calendar/meetings", "GET", undefined, uid).catch((error) => ({ _error: error }));
      const [settings, due] = await Promise.all([settingsRequest, firstTeamLoad ? null : dueRequest]);
      if (!active()) return;
      const previous = state.config;
      state.config = settings.config || null;
      state.events = Array.isArray(settings.events) ? settings.events : [];
      if (publicSignup) {
        const firstCursor = settings.next_history_before || null;
        if (firstCursor !== state.firstHistoryCursor) {
          state.history = [];
          state.loadedHistory = false;
        }
        state.firstHistoryCursor = firstCursor;
        if (!state.loadedHistory) state.cursor = firstCursor;
      }
      state.capabilities = settings.capabilities || { calendar: false, bot: false };
      relaySchedule();
      if (previous?.scope_revision !== state.config?.scope_revision || previous?.enabled !== state.config?.enabled) {
        state.picker = null;
        onSelectionChange?.();
      }
      state.dueLoading = firstTeamLoad;
      if (firstTeamLoad) { state.error = ""; render(); }
      const meetings = firstTeamLoad ? await dueRequest : due;
      if (!active()) return;
      state.dueLoading = false;
      state.due = publicSignup ? state.events : Array.isArray(meetings) ? meetings : Array.isArray(meetings?.meetings) ? meetings.meetings : Array.isArray(meetings?.events) ? meetings.events : [];
      state.error = meetings?._error?.message || "";
      render();
    } catch (error) { if (latest()) { state.dueLoading = false; notifyError(error); } }
    finally { if (latest()) refreshing = false; }
  }

  async function act(button) {
    if (state.disposed || state.busy || button.disabled) return;
    const action = button.dataset.action;
    const eventId = button.dataset.id;
    const selectedMode = q('[data-field="consent"]')?.value || "ask";
    const standingAttested = !!q('[data-field="standing-attest"]')?.checked;
    const scopeRevision = state.config?.scope_revision;
    const meetingAttested = eventId ? !!q(`[data-attest="${CSS.escape(eventId)}"]`)?.checked : false;
    const browserAttested = !!q('[data-field="browser-attest"]')?.checked;
    state.busy = true; state.error = ""; calendarNotice = ""; render();
    let syncError;
    try {
      const uid = state.uid;
      if (action.startsWith("download-")) {
        const kind = action.slice("download-".length);
        const result = await request(`/calendar/meetings/${encodeURIComponent(eventId)}/artifacts/${kind}`, "GET", undefined, uid);
        const url = new URL(result.url);
        if (url.protocol !== "https:" || url.hostname !== "storage.googleapis.com") throw new Error("Unexpected download location");
        const link = document.createElement('a'); link.href = url.href; link.target = '_blank'; link.rel = 'noopener'; link.textContent = 'Open download';
        state.download = {url:url.href, expiresAt:Date.now()+300000};
        q('[data-message]').replaceChildren(link); link.click();
      } else if (action === "earlier-recordings" && state.cursor) {
        const page = await request(`/calendar/meetings?history_before=${encodeURIComponent(state.cursor)}`, "GET", undefined, uid);
        state.history.push(...page.meetings);
        state.cursor = page.next_history_before || null;
        state.loadedHistory = true;
        return;
      } else if (action === "recover") {
        await request(`/calendar/meetings/${encodeURIComponent(eventId)}/recover`, "POST", {}, uid);
      } else if (action === "retry-notion") {
        await request(`/calendar/meetings/${encodeURIComponent(eventId)}/notion`, "POST", {}, uid);
      } else if (action === "calendar-oauth") {
        const result = await request("/calendar/oauth/start", "POST", {}, uid);
        const url = new URL(result.authorization_url);
        if (url.origin !== "https://accounts.google.com" || url.pathname !== "/o/oauth2/v2/auth" || url.username || url.password || url.hash)
          throw new Error("Google Calendar authorization is unavailable.");
        location.assign(url.href);
        return;
      } else if (action === "choose-calendars") {
        const result = await request("/calendar/sources", "GET", undefined, uid);
        const sources = result.sources;
        if (!Array.isArray(sources)) throw new Error("Google calendar choices are unavailable.");
        const saved = state.config?.enabled ? state.config.calendar_ids || [] : [];
        const selected = new Set(sources.filter(source => saved.includes(source.id)).map(source => source.id));
        state.picker = {sources, selected, unavailable: saved.length > selected.size};
      } else if (action === "cancel-calendars") {
        state.picker = null;
      } else if (action === "save-calendars") {
        const result = await request("/calendar/connect", "POST", { calendar_ids: [...state.picker.selected] }, uid);
        syncError = result.sync_error;
        state.picker = null;
      } else if (action === "save-consent") {
        const mode = selectedMode;
        const payload = { consent_mode: mode };
        if (mode === "approved") {
          if (!standingAttested) throw new Error("Confirm participant consent before enabling automatic joining.");
          payload.participant_consent_attested = true;
          payload.scope_revision = scopeRevision;
        }
        await request("/calendar/settings", "POST", payload, uid);
      } else if (action === "disconnect") {
        await request("/calendar/disconnect", "POST", {}, uid);
        state.picker = null;
      } else if (action === "sync") {
        await request("/calendar/sync", "POST", {}, uid);
      } else if (action === "audio-only" || action === "include-video") {
        await request(`/calendar/meetings/${encodeURIComponent(eventId)}/video-preference`, "POST", {enabled: action === "include-video"}, uid);
      } else if (action === "approve") {
        if (!meetingAttested) throw new Error("Confirm participant consent before approving this meeting.");
        await request(`/calendar/meetings/${encodeURIComponent(eventId)}/approve`, "POST", { participant_consent_attested: true }, uid);
      } else if (action === "decline") {
        await request(`/calendar/meetings/${encodeURIComponent(eventId)}/decline`, "POST", {}, uid);
      } else if (action === "browser-join") {
        if (!browserAttested) throw new Error("Confirm participant consent before requesting meeting entry.");
        const meeting = state.browserRequest;
        if (!meeting || !meetingURLAllowed(meeting.url)) throw new Error("This meeting link is not supported.");
        const desktop = state.capabilities?.provider === "desktop";
        if (desktop && !cloudProviderForURL(meeting.url, state.capabilities)) throw new Error("Cloud entry is not available for this meeting.");
        await request("/calendar/browser", "POST", { meeting_url: meeting.url, ...(meeting.title ? { title: meeting.title } : {}), participant_consent_attested: true }, uid);
        state.browserRequest = null;
      } else if (action === "browser-dismiss") {
        state.browserRequest = null;
      }
      if (state.uid === uid) {
        await refresh(true);
        if (syncError && state.uid === uid) state.error = syncError;
      }
    } catch (error) { if (!state.disposed) notifyError(error); }
    finally { state.busy = false; render(); }
  }

  const onClick = (event) => {
    const button = event.target.closest("button[data-action]");
    if (button && container.contains(button)) act(button);
  };
  const onChange = (event) => {
    const checkbox = event.target.closest("input[data-calendar-choice]");
    if (!checkbox || !state.picker) return;
    const selected = state.picker.selected;
    if (checkbox.checked) selected.add(checkbox.value);
    else selected.delete(checkbox.value);
    q('[data-action="save-calendars"]').disabled = !selected.size || selected.size > 25;
  };
  container.addEventListener("click", onClick);
  container.addEventListener("change", onChange);
  const onVisibility = () => {
    clearInterval(pollTimer);
    pollTimer = null;
    if (!document.hidden && !state.disposed) { refresh(); pollTimer = setInterval(refresh, 5000); }
  };
  document.addEventListener("visibilitychange", onVisibility);
  const fragmentRequest = readFragmentRequest(compact);
  state.browserRequest = publicSignup ? null : fragmentRequest;
  refresh();
  if (!document.hidden) pollTimer = setInterval(refresh, 5000);

  return {
    refresh,
    resetAccount() {
      ++refreshNumber;
      refreshing = false;
      clearForAccountChange();
      render();
    },
    dispose() {
      state.disposed = true;
      clearInterval(pollTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      container.removeEventListener("click", onClick);
      container.removeEventListener("change", onChange);
      container.replaceChildren();
    },
  };
}
