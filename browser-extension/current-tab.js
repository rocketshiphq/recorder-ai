(() => {
  const extension = globalThis.ReelExtension ?? require('./organization.js');
  const STORAGE_KEY = 'reelCurrentTabCapture';
  const START_ALARM = 'reel-current-tab-start';
  const BUSY = new Set(['preparing', 'countdown', 'recording', 'paused', 'finishing']);
  const PAGE_STATES = new Set([...BUSY, 'saved', 'error']);
  const POPUP_ACTIONS = new Set(['status', 'screen', 'start', 'pause', 'resume', 'stop', 'open']);

  function sourceOrigin(tab, helperActive = false) {
    if ((!helperActive && tab?.active !== true) || !tab?.url || tab.discarded) return null;
    try {
      const url = new URL(tab.url);
      if (tab.pendingUrl && new URL(tab.pendingUrl).origin !== url.origin) return null;
      return ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
    } catch {
      return null;
    }
  }

  function createCurrentTabManager(api, recordURL) {
    const recorderURL = extension.currentTabRecordPage(recordURL);
    let queue = Promise.resolve();
    const serialize = fn => (...args) => {
      const operation = queue.then(() => fn(...args));
      queue = operation.catch(() => {});
      return operation;
    };
    const read = async () => (await api.storage.session.get(STORAGE_KEY))[STORAGE_KEY];
    const getTab = id => Number.isInteger(id) ? api.tabs.get(id).catch(() => null) : null;
    const send = (capture, type, detail = {}) => api.tabs.sendMessage(
      capture.helperTabId, { type, ...detail }, { documentId: capture.documentId },
    ).catch(() => false);
    const status = (capture, error) => ({
      configured: Boolean(recorderURL),
      state: capture?.state || 'idle',
      error: error || capture?.error || '',
    });

    async function write(capture) {
      await api.storage.session.set({ [STORAGE_KEY]: capture });
      const badge = { recording: 'REC', paused: 'II', preparing: '…', countdown: '…', finishing: '…', error: '!' };
      await api.action.setBadgeText({ text: badge[capture.state] || '' }).catch(() => {});
    }

    async function closeHelper(capture, closeActive = false) {
      const helper = await getTab(capture.helperTabId);
      if (!helper || (helper.active && !closeActive) || ![recorderURL, 'about:blank'].includes(helper.url) ||
          (helper.pendingUrl && helper.pendingUrl !== recorderURL)) return false;
      if (capture.documentId && !await send(capture, 'REEL_TAB_CAPTURE_PING')) return false;
      return api.tabs.remove(helper.id).then(() => true, () => false);
    }

    async function fail(capture, error, closeInactive = false) {
      await api.alarms.clear(START_ALARM);
      await write({ ...capture, state: 'error', error });
      if (closeInactive) await closeHelper(capture);
    }

    async function start(capture, message) {
      if (!recorderURL || BUSY.has(capture?.state)) return status(capture);
      const source = await getTab(message.tabId);
      const origin = sourceOrigin(source);
      if (!origin || source.url === recorderURL) return status(capture, 'Open a website tab and click Recorder AI there.');
      const previous = await getTab(capture?.helperTabId);
      const request = {
        state: 'preparing', sourceTabId: source.id, sourceOrigin: origin, recorderURL,
        tabAudio: message.tabAudio === true, mic: message.mic === true,
        camera: message.camera === true, setup: message.setup === true,
      };
      try {
        const helper = await api.tabs.create({ url: 'about:blank', windowId: source.windowId, active: false, pinned: true });
        request.helperTabId = helper.id;
        await write(request);
        await api.alarms.create(START_ALARM, { delayInMinutes: request.setup ? 2 : 0.5 });
        await api.tabs.update(helper.id, { url: recorderURL, autoDiscardable: false });
        if (previous && !previous.active && previous.url === recorderURL) await api.tabs.remove(previous.id).catch(() => {});
      } catch {
        await fail(request, 'Could not open the recorder. Try again.', true);
      }
      return status(await read());
    }

    async function recorderReady(capture, sender, confirmed) {
      if (capture.state !== 'preparing' || capture.started) return;
      if (confirmed) {
        if (!capture.setup || !capture.documentId || sender.documentId !== capture.documentId) return;
      } else if (capture.documentId) return;
      const helper = await getTab(capture.helperTabId);
      const source = await getTab(capture.sourceTabId);
      if (sourceOrigin(source, confirmed && helper?.active) !== capture.sourceOrigin) {
        return fail(capture, 'The source tab changed. Open it and start again.', true);
      }
      if (helper?.url !== recorderURL || (helper.pendingUrl && helper.pendingUrl !== recorderURL)) {
        return fail(capture, 'The recorder navigated away. Start again.');
      }
      capture.documentId = sender.documentId;
      await write(capture);
      if (capture.setup && !confirmed) {
        await activate(helper);
        const ok = await send(capture, 'REEL_TAB_CAPTURE_SETUP', { camera: capture.camera, mic: capture.mic, tabAudio: capture.tabAudio });
        if (!ok) await fail(capture, 'Reload Recorder AI and try again.');
        return;
      }
      let streamId;
      try {
        streamId = await api.tabCapture.getMediaStreamId({ targetTabId: source.id, consumerTabId: helper.id });
      } catch (error) {
        const active = String(error?.message).includes('active stream');
        return fail(capture, active ? 'This tab is already being recorded.' : 'Chrome could not share this tab. Click Recorder AI on the tab and try again.', true);
      }
      const accepted = streamId && await send(capture, 'REEL_TAB_CAPTURE_START', { streamId, mic: capture.mic, tabAudio: capture.tabAudio, camera: capture.camera });
      if (!accepted) return fail(capture, 'The recorder could not start. Try again.', true);
      await write({ ...capture, started: true });
      await api.alarms.clear(START_ALARM);
    }

    async function activate(tab) {
      await api.tabs.update(tab.id, { active: true });
      await api.windows.update(tab.windowId, { focused: true });
    }

    async function restoreSource(capture) {
      const helper = await getTab(capture.helperTabId);
      if (helper?.url !== recorderURL || !helper.active) return;
      const source = await getTab(capture.sourceTabId);
      if (!source || source.windowId !== helper.windowId) return;
      const window = await api.windows.get(helper.windowId);
      if (window.focused) await api.tabs.update(source.id, { active: true });
    }

    async function recorderState(capture, message) {
      if (!BUSY.has(capture.state) || !PAGE_STATES.has(message.state)) return;
      if (capture.state === 'finishing' && !['finishing', 'saved', 'error'].includes(message.state)) return;
      const error = message.state === 'error' ? String(message.error || 'Recording could not be completed.').trim().slice(0, 240) : '';
      if (capture.setup) {
        await write({ ...capture, state: message.state, error });
        if (message.state === 'countdown') await restoreSource(capture);
        return;
      }
      const micPrompt = capture.mic && message.state === 'preparing' && message.micPrompt === true;
      const next = { ...capture, state: message.state, started: true, error, micPrompt };
      if (micPrompt && !capture.micPrompt) {
        const helper = await getTab(capture.helperTabId);
        if (helper?.url === recorderURL && !helper.active && (!helper.pendingUrl || helper.pendingUrl === recorderURL)) {
          await write({ ...next, restoreSource: true });
          await activate(helper);
          return;
        }
      }
      await write({ ...next, restoreSource: micPrompt && capture.restoreSource === true });
      if (!micPrompt && capture.restoreSource) await restoreSource(capture);
    }

    async function setPaused(capture, paused) {
      if (capture?.state !== (paused ? 'recording' : 'paused') || !capture.documentId) return status(capture);
      if (!await send(capture, 'REEL_TAB_CAPTURE_SET_PAUSED', { paused })) {
        return status(capture, 'Could not change the recording. Open the recorder to check its controls.');
      }
      return status(capture);
    }

    async function stop(capture) {
      if (!BUSY.has(capture?.state) || capture.state === 'finishing') return status(capture);
      const result = capture.documentId && await send(capture, 'REEL_TAB_CAPTURE_STOP');
      if (!capture.started || (result?.awaitingMic && await closeHelper(capture, true))) {
        await fail(capture, 'Recording canceled before it started.');
        if (!capture.started) await closeHelper(capture, true);
      } else if (!result?.accepted && result?.state !== 'finishing') {
        return status(capture, 'Could not stop from the toolbar. Open the recorder to check the recording.');
      } else {
        await write({ ...capture, state: 'finishing' });
      }
      return status(await read());
    }

    async function open(capture) {
      if (!recorderURL) return status(capture);
      const helper = await getTab(capture?.helperTabId);
      if (helper?.url === recorderURL && (!helper.pendingUrl || helper.pendingUrl === recorderURL)) await activate(helper);
      else await api.tabs.create({ url: new URL('?source=tab#local-recordings', recordURL).href, active: true });
      return status(capture);
    }

    async function message(message, sender) {
      const stored = await read();
      const capture = stored?.recorderURL === recorderURL ? stored : null;
      if (message.type === 'REEL_TAB_CAPTURE_POPUP') {
        if (message.action === 'screen' && recordURL && !BUSY.has(capture?.state)) {
          const url = new URL(recordURL);
          url.searchParams.set('source', 'screen');
          url.searchParams.set('entry', 'extension');
          url.searchParams.set('camera', message.camera === true ? 'on' : 'off');
          url.searchParams.set('mic', message.mic === true ? 'on' : 'off');
          url.searchParams.set('sound', message.tabAudio === true ? 'on' : 'off');
          await api.tabs.create({ url: url.href, active: true });
          return status(capture);
        }
        if (message.action === 'start') return start(capture, message);
        if (message.action === 'pause' || message.action === 'resume') return setPaused(capture, message.action === 'pause');
        if (message.action === 'stop') return stop(capture);
        if (message.action === 'open') return open(capture);
        return status(capture);
      }
      if (!capture || sender.tab?.id !== capture.helperTabId) return;
      if (message.type === 'REEL_TAB_CAPTURE_READY') return recorderReady(capture, sender, message.confirmed === true);
      if (sender.documentId === capture.documentId) return recorderState(capture, message);
    }

    async function removed(tabId) {
      const capture = await read();
      if (!BUSY.has(capture?.state)) return;
      if (tabId === capture.helperTabId) return fail(capture, 'The recorder tab was closed. Reopen Recorder to check for a recovered recording.');
      if (tabId !== capture.sourceTabId || capture.state === 'finishing') return;
      if (!capture.started) return fail(capture, 'The source tab was closed before recording started.', true);
      // The recorder also handles an ended media track and can finish saving independently.
      await stop(capture);
    }

    async function updated(tabId, change) {
      const capture = await read();
      if (tabId !== capture?.helperTabId || !BUSY.has(capture.state)) return;
      // Queued update events can describe the helper's previous about:blank document.
      const helper = await getTab(tabId);
      if (helper?.url && helper.url !== recorderURL && (capture.documentId || helper.url !== 'about:blank')) {
        if (capture.documentId) await send(capture, 'REEL_TAB_CAPTURE_STOP');
        await fail(capture, 'The recorder navigated away. Reopen Recorder to check for a recovered recording.');
      } else if (capture.documentId && (helper?.discarded || (change.status === 'complete' && !await send(capture, 'REEL_TAB_CAPTURE_PING')))) {
        await fail(capture, 'The recorder page was reloaded. Reopen Recorder to check for a recovered recording.');
      }
    }

    async function timedOut() {
      const capture = await read();
      if (capture?.state === 'preparing' && !capture.started) await fail(capture, 'The recorder did not load. Check your connection and try again.', true);
    }

    return { message: serialize(message), removed: serialize(removed), updated: serialize(updated), timedOut: serialize(timedOut) };
  }

  function installCurrentTabManager(api, recordURL) {
    const manager = createCurrentTabManager(api, recordURL);
    const recorderURL = extension.currentTabRecordPage(recordURL);
    api.runtime.onMessage.addListener((message, sender, respond) => {
      if (sender.id !== api.runtime.id) return false;
      const popup = message?.type === 'REEL_TAB_CAPTURE_POPUP' && POPUP_ACTIONS.has(message.action) && sender.url === api.runtime.getURL('popup.html');
      const recorder = ['REEL_TAB_CAPTURE_READY', 'REEL_TAB_CAPTURE_STATE'].includes(message?.type) && recorderURL &&
        sender.url === recorderURL && sender.frameId === 0 && typeof sender.documentId === 'string';
      if (!popup && !recorder) return false;
      manager.message(message, sender).then(respond, () => respond({ configured: Boolean(recorderURL), state: 'error', error: 'Recorder is unavailable. Try again.' }));
      return true;
    });
    api.tabs.onRemoved.addListener(tabId => { void manager.removed(tabId).catch(() => {}); });
    api.tabs.onUpdated.addListener((tabId, change) => {
      if (change.url || change.status === 'complete' || change.discarded) void manager.updated(tabId, change).catch(() => {});
    });
    api.alarms.onAlarm.addListener(alarm => {
      if (alarm.name === START_ALARM) void manager.timedOut().catch(() => {});
    });
  }

  const api = { STORAGE_KEY, START_ALARM, createCurrentTabManager, installCurrentTabManager };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(extension, api);
})();
