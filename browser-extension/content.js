(() => {
  const { recordURL } = globalThis.ReelExtension;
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
    const recovery = (mac || windows) && joined && roomState?.failure && roomState.id;
    const key = recovery ? 'reel-meeting-recovery:' + recovery : dismissedKey;
    if ((!recovery && (roomState?.managed || roomState?.failure || !shouldPrompt(meeting, { activelyJoined: joined }))) || sessionStorage.getItem(key)) {
      previous?.remove(); return;
    }
    const view = recovery ? roomState.failure + recovery : 'ask';
    if (previous?.dataset.view === view) return;
    previous?.remove();
    const banner = document.createElement('aside');
    banner.id = promptId;
    banner.dataset.view = view;
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Notetaker AI meeting prompt');
    banner.style.cssText = 'position:fixed;z-index:2147483647;right:20px;bottom:20px;max-width:360px;padding:14px 16px;background:#202124;color:#fff;border:1px solid #5f6368;border-radius:12px;box-shadow:0 4px 18px #0005;font:14px/1.4 system-ui,sans-serif;';
    const text = document.createElement('span');
    text.textContent = recovery
      ? (roomState.failure === 'lobby_denied' ? 'Notetaker AI was denied entry.' : 'No response from host.')
      : 'Meeting detected';
    text.style.cssText = 'display:block;margin-bottom:10px;';
    const buttonStyle = 'border:0;border-radius:7px;padding:7px 12px;margin-right:8px;cursor:pointer;font:inherit;';
    const allow = document.createElement('button');
    allow.textContent = recovery ? (mac ? 'Take notes on this Mac' : 'Take notes on this PC') : meeting.provider === 'zoom' ? 'Open Notetaker AI' : 'Ask to join';
    allow.style.cssText = `${buttonStyle}background:#8ab4f8;color:#202124;`;
    allow.addEventListener('click', () => {
      // Pass the exact accepted URL, including a provider's valid query/passcode.
      sessionStorage.setItem(key, '1');
      if (recovery) void chrome.runtime.sendMessage({ type: 'REEL_ROOM_STATE', attending: true, dismissedId: recovery }).catch(() => {});
      if (recovery) {
        location.href = 'reel-notetaker://record-open-call?id=' + encodeURIComponent(recovery);
        banner.remove(); return;
      }
      const request = encodeURIComponent(JSON.stringify({ provider: meeting.provider, url: meeting.url }));
      window.open(`${recordURL.href}#meeting-request=${request}`, '_blank', 'noopener');
      banner.remove();
    });
    const later = document.createElement('button');
    later.textContent = 'Not now';
    later.style.cssText = `${buttonStyle}background:#3c4043;color:#fff;`;
    later.addEventListener('click', () => {
      sessionStorage.setItem(key, '1');
      if (recovery) void chrome.runtime.sendMessage({ type: 'REEL_ROOM_STATE', attending: true, dismissedId: recovery }).catch(() => {});
      banner.remove();
    });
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
