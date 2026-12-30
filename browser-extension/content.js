(() => {
  const { meetingPage, schedulePage, recordURL } = globalThis.ReelExtension;
  if (!recordURL) return;
  const { parseMeetingURL, shouldPrompt } = globalThis.MeetingParser;
  let meeting = parseMeetingURL(location.href);
  if (!meeting) return;

  let dismissedKey = '';
  let roomState = null;
  let stateReady = false;
  function updateOccurrence(url) {
    roomState = null;
    stateReady = !chrome.runtime.sendMessage;
    meeting = parseMeetingURL(url);
    const parsed = new URL(url);
    dismissedKey = `reel-meeting-seen:${parsed.origin}${parsed.pathname}${parsed.search}`;
  }
  updateOccurrence(location.href);
  const promptId = 'reel-meeting-prompt';
  const notices = {
    lobby_denied: 'Notetaker AI was denied entry.',
    lobby_timeout: 'No response from host.',
    auth: 'Notetaker AI couldn’t sign in. Recording hasn’t started.',
    startup: 'Notetaker AI couldn’t start recording.',
    capture_interrupted: 'Recording stopped early. Part of this meeting may be missing.',
    pending: 'Recording hasn’t started. Check whether the host needs to admit Notetaker AI.',
    prolonged_silence: 'No sound detected for 90 seconds. Check the meeting audio.',
    capture_stale: 'Recording status is out of date. Check whether Notetaker AI is still in the call.',
    failed: 'Notetaker AI couldn’t record the full meeting. Check the recording status.',
  };
  let timer = 0;

  // These controls only indicate an active call. Join/preview screens do not match.
  function activelyJoined() {
    const labels = [...document.querySelectorAll('button,[role="button"],[aria-label]')]
      .filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
      .map(el => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.textContent || ''}`)
      .join(' ').toLowerCase();
    return /\b(leave call|leave meeting|end call|hang up)\b/.test(labels);
  }

  function addPrompt() {
    const previous = document.getElementById(promptId);
    if (!meeting || !stateReady || document.hidden) { previous?.remove(); return; }
    const joined = activelyJoined();
    const mac = /Mac/.test(navigator.platform) && !(navigator.maxTouchPoints > 1);
    const windows = /^Win/.test(navigator.platform);
    const kind = roomState?.failure || roomState?.warning;
    const noticeId = joined && Object.hasOwn(notices, kind) && roomState.id;
    const recovery = noticeId && (mac || windows) && roomState.failure;
    const key = noticeId ? `reel-meeting-recovery:${noticeId}:${kind}` : dismissedKey;
    if ((!noticeId && (mac || roomState?.managed || kind || !shouldPrompt(meeting, { activelyJoined: joined }))) || sessionStorage.getItem(key)) {
      previous?.remove(); return;
    }
    const view = noticeId ? `${kind}:${recovery ? 'local' : 'status'}:${noticeId}` : 'ask';
    if (previous?.dataset.view === view) return;
    previous?.remove();
    const banner = document.createElement('aside');
    banner.id = promptId;
    banner.dataset.view = view;
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Notetaker AI meeting prompt');
    const text = document.createElement('span');
    text.textContent = noticeId ? notices[kind] : 'Meeting detected';
    function dismiss() {
      sessionStorage.setItem(key, '1');
      if (noticeId) void chrome.runtime.sendMessage({ type: 'REEL_ROOM_STATE', attending: true, dismissedId: noticeId, dismissedKind: kind }).catch(() => {});
      banner.remove();
    }
    const allow = document.createElement('button');
    allow.textContent = recovery ? (mac ? 'Take notes on this Mac' : 'Take notes on this PC')
      : noticeId ? 'Check recording status' : meeting.provider === 'zoom' ? 'Open Notetaker AI' : 'Ask to join';
    allow.addEventListener('click', () => {
      dismiss();
      if (noticeId) {
        if (recovery) location.href = 'reel-notetaker://record-open-call?id=' + encodeURIComponent(noticeId);
        else window.open(`${schedulePage(recordURL).href}#calendar-meeting=${encodeURIComponent(noticeId)}`, '_blank', 'noopener');
        return;
      }
      // Pass the exact accepted URL, including a provider's valid query/passcode.
      const request = encodeURIComponent(JSON.stringify({ provider: meeting.provider, url: meeting.url }));
      window.open(`${meetingPage(recordURL).href}#meeting-request=${request}`, '_blank', 'noopener');
    });
    const later = document.createElement('button');
    later.textContent = 'Not now';
    later.addEventListener('click', dismiss);
    banner.append(text, allow, later);
    document.documentElement.append(banner);
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = 0; addPrompt(); }, 400);
  }
  async function refreshRoom() {
    const url = location.href;
    if (!meeting || document.hidden || !chrome.runtime.sendMessage) return;
    try {
      const current = await chrome.runtime.sendMessage({ type: 'REEL_ROOM_STATE', attending: activelyJoined() });
      if (url !== location.href) return;
      roomState = current;
    } catch { if (url === location.href) roomState = null; }
    if (url === location.href) { stateReady = true; schedule(); }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshRoom(); schedule(); });
  refreshRoom();
  setInterval(refreshRoom, 5000);
  schedule();
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label', 'title'] });
  // SPA navigation: only re-evaluate on this tab and only for supported meeting URLs.
  let lastURL = location.href;
  setInterval(() => {
    if (location.href === lastURL) return;
    lastURL = location.href;
    updateOccurrence(lastURL);
    refreshRoom();
    if (!meeting) { document.getElementById(promptId)?.remove(); return; }
    schedule();
  }, 1000);
})();

// The recorder must request this particular room and the user must already
// have enabled Meet's own captions. No DOM collection runs on other providers.
(() => {
  if (!globalThis.ReelExtension.recordURL || location.origin !== 'https://meet.google.com') return;
  const room = () => {
    const meeting = globalThis.MeetingParser.parseMeetingURL(location.href);
    return meeting?.provider === 'google-meet' && new URL(meeting.url).pathname.slice(1);
  };
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const region = () => {
    const roots = [...document.querySelectorAll('div[role="region"][aria-label="Captions"]')].filter(visible);
    return roots.length === 1 ? roots[0] : null;
  };
  const inCall = () => [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')]
    .some(button => visible(button) && /^(leave call|leave meeting|hang up)(\b|$)/i.test(button.ariaLabel));
  let owner;
  chrome.runtime.onConnect?.addListener(port => {
    if (port.name !== 'REEL_MEET_CAPTIONS') return;
    if (port.sender?.id !== chrome.runtime.id || owner) return port.disconnect();
    let recordingId, code, clock, pausedAt, pausedMs = 0, root, heartbeat, expiry;
    let rows = new WeakMap();
    const turns = [];
    let chars = 0;
    const observer = new MutationObserver(scan);
    function suspend() {
      observer.disconnect();
      root = null;
      rows = new WeakMap();
    }
    function clear() {
      suspend();
      clearInterval(heartbeat);
      clearTimeout(expiry);
      window.removeEventListener('pagehide', disconnect);
      turns.length = 0;
      if (owner === port) owner = null;
    }
    function disconnect() {
      clear();
      port.disconnect();
    }
    function attach() {
      if (!inCall() || room() !== code) return false;
      root = region();
      // A quiet call can have captions turned on before the first region exists.
      if (!root && ![...document.querySelectorAll('button[aria-label="Turn off live captions"], [role="button"][aria-label="Turn off live captions"]')].some(visible)) return false;
      // Ignore pre-existing lines and any revisions to them, including lines
      // that appeared while the recording was paused.
      for (const row of document.querySelectorAll('div[role="region"][aria-label="Captions"] div.nMcdL')) rows.set(row, null);
      observer.observe(root || document.body, { childList: true, characterData: !!root, subtree: true });
      return true;
    }
    function scan() {
      if (room() !== code || !inCall()) return suspend();
      if (!root) {
        root = region();
        if (!root) return;
        observer.disconnect();
        observer.observe(root, { childList: true, characterData: true, subtree: true });
      } else if (!root.isConnected || region() !== root) return suspend();
      const now = Math.round(performance.now() - clock - pausedMs) / 1000;
      const candidates = root.querySelectorAll('div.nMcdL');
      if (candidates.length > 128) return;
      for (const row of candidates) {
        const previous = rows.get(row);
        if (previous === null || !visible(row)) continue;
        const authors = row.querySelectorAll('span.NWpY1d');
        const lines = row.querySelectorAll('div.ygicle');
        if (authors.length !== 1 || lines.length !== 1) continue;
        const name = authors[0].textContent.trim().replace(/\s+/gu, ' ');
        const text = lines[0].textContent.trim().replace(/\s+/gu, ' ');
        if (!name || name.length > 120 || /[<>\p{C}]/u.test(name) ||
            /^(you|me|self|unknown|anonymous|guest|participant|speaker)( \d+)?$/i.test(name) ||
            !text || text.length > 12000 || previous?.text === text) continue;
        // Meet revises the end of a line in place. Preserve completed lines
        // when it reuses that same element for another speaker or sentence.
        const revise = previous && previous.speaker_name === name &&
          (text.startsWith(previous.text) || (!/[.!?…]$/.test(previous.text) && now - previous.end < 3));
        const nextChars = chars + name.length + text.length -
          (revise ? previous.speaker_name.length + previous.text.length : 0);
        if (nextChars > 150000 || (!revise && turns.length >= 1000)) return suspend();
        chars = nextChars;
        const turn = revise ? previous : { start: now, speaker_name: name };
        // A final caption may appear in a single DOM update. Give it
        // a nonzero interval even if there is never a revision.
        turn.end = Math.max(now, turn.start + 0.001);
        turn.text = text;
        if (!revise) turns.push(turn);
        rows.set(row, turn);
      }
    }
    port.onDisconnect.addListener(clear);
    port.onMessage.addListener(message => {
      const { action } = message;
      if (action === 'start' && !recordingId && !owner) {
        recordingId = message.recordingId;
        code = message.roomCode;
        const elapsed = Date.now() - message.startedAt;
        if (!recordingId || !Number.isFinite(elapsed) || elapsed < 0 || elapsed > 30000 || !attach()) return disconnect();
        owner = port;
        clock = performance.now() - elapsed;
        window.addEventListener('pagehide', disconnect);
        // MV3 workers can sleep after 30 seconds without messages.
        heartbeat = setInterval(() => {
          if (room() !== code) return disconnect();
          if (root && (!root.isConnected || !inCall())) suspend();
          port.postMessage({ action: 'heartbeat', recordingId });
        }, 20000);
        expiry = setTimeout(disconnect, 24 * 3600000);
      } else if (owner !== port || message.recordingId !== recordingId || room() !== code) {
        return disconnect();
      } else if (action === 'pause' && pausedAt === undefined) {
        pausedAt = performance.now();
        suspend();
      } else if (action === 'resume' && pausedAt !== undefined) {
        pausedMs += performance.now() - pausedAt;
        pausedAt = undefined;
        if (!attach()) suspend();
      } else if (action === 'stop' || action === 'discard') {
        const result = { action, recordingId, ok: true };
        if (action === 'stop') {
          result.turns = turns;
          if (new TextEncoder().encode(JSON.stringify(turns)).length > 1000000) result.turns = [];
        }
        port.postMessage(result);
        clear();
        return;
      } else return disconnect();
      port.postMessage({ action, recordingId, ok: true });
    });
  });
})();
