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
