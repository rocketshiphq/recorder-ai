(() => {
  const { currentTabRecordPage, isSchedulePage, isRecorderPage, recordURL } = globalThis.ReelExtension;
  const recorderActions = new Set(['active', 'open', 'stop', 'pause', 'cancel']);
  chrome.runtime.onMessage?.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || message?.type !== 'REEL_RECORDER_SHORTCUT' ||
        !recorderActions.has(message.action) || !isRecorderPage(location.href, recordURL)) return false;
    const command = new CustomEvent('reel-recorder-shortcut', { detail: message.action, cancelable: true });
    sendResponse(!document.dispatchEvent(command));
    return false;
  });
  window.addEventListener('message', event => {
    if (!recordURL || event.source !== window || event.origin !== location.origin) return;
    if (!isSchedulePage(location.href, recordURL)) return;
    const data = event.data;
    if (!data || data.type !== 'REEL_MEETING_SCHEDULE' || !Array.isArray(data.events)) return;
    const events = data.events.slice(0, 100).map(event => ({
      id: event?.id,
      title: event?.title,
      start: event?.start,
      end: event?.end,
      status: event?.status,
      capture_provider: event?.capture_provider,
      room_key: event?.room_key, failure_category: event?.failure_category, failed_at: event?.failed_at, continuation_status: event?.continuation_status,
      local_fallback_allowed: event?.local_fallback_allowed === true,
      audio_warning: event?.audio_warning, capture_stale: event?.capture_stale === true,
    }));
    chrome.runtime.sendMessage({
      type: 'REEL_MEETING_SCHEDULE',
      uid: typeof data.uid === 'string' ? data.uid : null,
      consent_mode: data.consent_mode,
      events,
    });
  });

  // One port per recording. Closing or navigating either document revokes the
  // connection. No caption data is stored in the extension service worker.
  if (window === window.top && globalThis.ReelExtension.isCaptionRecorder(location.href, recordURL)) {
    let active;
    const validPage = () => globalThis.ReelExtension.isCaptionRecorder(location.href, recordURL);
    function close() {
      active?.port.disconnect();
      active = null;
    }
    window.addEventListener('pagehide', close);
    window.addEventListener('message', ({ source, origin, data }) => {
      if (!validPage()) { close(); return; }
      if (source !== window || origin !== location.origin || data?.type !== 'REEL_MEET_CAPTIONS') return;
      const { action, recordingId, roomCode, startedAt } = data;
      if (typeof recordingId !== 'string' || !/^[a-f0-9-]{36}$/i.test(recordingId)) return;
      const reply = (action, ok, turns) => {
        if (validPage()) window.postMessage({
          type: 'REEL_MEET_CAPTIONS_RESULT', recordingId, action, ok,
          ...(ok && action === 'stop' ? { turns } : {}),
        }, origin);
      };
      if (action === 'start') {
        if (active || typeof roomCode !== 'string' || !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(roomCode) ||
            !Number.isFinite(startedAt) || Math.abs(Date.now() - startedAt) > 30000) return reply(action, false);
        const port = chrome.runtime.connect({ name: 'REEL_MEET_CAPTIONS' });
        active = { port, recordingId, action };
        port.onDisconnect.addListener(() => {
          if (active?.port !== port) return;
          reply(active.action, false);
          active = null;
        });
        port.onMessage.addListener(result => {
          if (active?.port !== port || result.recordingId !== recordingId) return;
          if (!validPage()) return close();
          if (result.action === 'heartbeat') return;
          reply(result.action, result.ok === true, result.turns);
          if (!result.ok || result.action === 'stop' || result.action === 'discard') close();
        });
        port.postMessage({ action, recordingId, roomCode, startedAt });
      } else if (['pause', 'resume', 'stop', 'discard'].includes(action)) {
        if (active?.recordingId !== recordingId) return reply(action, false);
        active.action = action;
        active.port.postMessage({ action, recordingId });
      }
    });
  }

  const captureURL = currentTabRecordPage(recordURL);
  if (location.href !== captureURL) return;
  const root = document.documentElement;
  const notify = message => { void chrome.runtime.sendMessage(message).catch(() => {}); };
  let ready = false;
  let started = false;
  let streamId;
  let lastState;
  function report() {
    if (location.href !== captureURL) return;
    if (!ready && root.dataset.reelExtensionReady === '1') {
      ready = true;
      notify({ type: 'REEL_TAB_CAPTURE_READY' });
    }
    if (!started || !root.dataset.reelExtensionState) return;
    const state = {
      type: 'REEL_TAB_CAPTURE_STATE',
      state: root.dataset.reelExtensionState,
      error: (root.dataset.reelExtensionError || '').replaceAll(streamId || '\u0000', '[redacted]'),
      micPrompt: root.dataset.reelExtensionMicPermission === 'prompt',
    };
    const snapshot = JSON.stringify(state);
    if (snapshot !== lastState) {
      lastState = snapshot;
      notify(state);
    }
    if (state.state === 'saved' || state.state === 'error') streamId = undefined;
  }
  new MutationObserver(report).observe(root, {
    attributeFilter: ['data-reel-extension-ready', 'data-reel-extension-state', 'data-reel-extension-error', 'data-reel-extension-mic-permission'],
  });
  report();

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (message?.type === 'REEL_TAB_CAPTURE_SETUP') {
      if (location.href !== captureURL || !ready || started) return false;
      const detail = { camera: message.camera === true, mic: message.mic === true, tabAudio: message.tabAudio === true };
      const accepted = !document.dispatchEvent(new CustomEvent('reel-extension-setup', { detail, cancelable: true }));
      if (accepted) document.addEventListener('reel-extension-confirm', () => {
        notify({ type: 'REEL_TAB_CAPTURE_READY', confirmed: true });
      }, { once: true });
      sendResponse(accepted);
    } else if (message?.type === 'REEL_TAB_CAPTURE_START') {
      if (location.href !== captureURL || !ready || started || typeof message.streamId !== 'string' || !message.streamId) return false;
      streamId = message.streamId;
      const detail = { streamId, camera: message.camera === true, mic: message.mic === true, tabAudio: message.tabAudio === true };
      started = !document.dispatchEvent(new CustomEvent('reel-extension-start', { detail, cancelable: true }));
      if (started) report();
      else streamId = undefined;
      sendResponse(started);
    } else if (message?.type === 'REEL_TAB_CAPTURE_SET_PAUSED' && started &&
               location.href === captureURL && typeof message.paused === 'boolean') {
      const command = new CustomEvent('reel-extension-set-paused', { detail: message.paused, cancelable: true });
      sendResponse(!document.dispatchEvent(command));
    } else if (message?.type === 'REEL_TAB_CAPTURE_STOP' && started) {
      const state = root.dataset.reelExtensionState;
      const awaitingMic = state === 'preparing' && root.dataset.reelExtensionMicPermission === 'prompt';
      const accepted = !document.dispatchEvent(new CustomEvent('reel-extension-stop', { cancelable: true }));
      sendResponse({ accepted, awaitingMic, state });
    } else if (message?.type === 'REEL_TAB_CAPTURE_PING') {
      sendResponse(location.href === captureURL && ready);
    }
    return false;
  });
})();
