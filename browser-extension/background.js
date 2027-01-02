(() => {
  if (typeof importScripts === 'function') importScripts('organization.js', 'current-tab.js', 'parser.js');
  const extension = globalThis.ReelExtension ?? require('./organization.js');
  const STORAGE_KEY = 'reelMeetingAlertState';
  const PREFIX = 'reel-meeting:';
  const MAX_EVENTS = 100;
  const RETRY_DELAY_MS = 60_000;
  const MAX_TITLE = 140;
  const MAX_ID = 160;
  const ALLOWED_STATUSES = new Set(['scheduled', 'awaiting_consent']);
  const ROOM_STATUSES = new Set(['scheduled', 'awaiting_consent', 'dispatching', 'requesting_entry', 'awaiting_admission', 'joined', 'recording', 'failed', 'completed', 'declined', 'cancelled']);
  const ICON = 'icon128.png';

  function cleanEvent(raw, now) {
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > MAX_ID) return null;
    const roomKey = /^[0-9a-f]{64}$/.test(raw.room_key || '') ? raw.room_key : null;
    if (!ALLOWED_STATUSES.has(raw.status) && !(roomKey && ROOM_STATUSES.has(raw.status))) return null;
    const start = Date.parse(raw.start);
    const end = Date.parse(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end <= now) return null;
    const title = typeof raw.title === 'string' ? raw.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_TITLE) : '';
    const failure = !raw.continuation_status && ['lobby_denied', 'lobby_timeout', 'auth', 'capture_interrupted', 'startup'].includes(raw.failure_category) ? raw.failure_category : null;
    return { id: raw.id, title, start, end, status: raw.status, alerted: false, roomKey, failure, failedAt: Date.parse(raw.failed_at) || 0,
      continuing: Boolean(raw.continuation_status), cloud: raw.capture_provider === 'cloud',
      desktop: raw.capture_provider === 'desktop', localAllowed: raw.local_fallback_allowed === true,
      silent: raw.audio_warning === 'prolonged_silence', stale: raw.capture_stale === true };
  }

  function roomNotice(event, time, consentMode) {
    if (event.continuing || event.desktop || time < event.start) return null;
    if (event.status === 'failed' && event.failedAt > 0 && event.failedAt <= time && time - event.failedAt <= 180000) {
      if (!event.failure) return { warning: 'failed' };
      if (['lobby_timeout', 'lobby_denied'].includes(event.failure) || event.localAllowed) return { failure: event.failure };
      return { warning: event.failure };
    }
    if (event.status === 'recording') {
      if (event.stale) return { warning: 'capture_stale' };
      if (event.silent) return { warning: 'prolonged_silence' };
    }
    const scheduled = event.cloud && consentMode === 'approved' && event.status === 'scheduled';
    if (time - event.start >= 60000 && (scheduled || ['dispatching', 'requesting_entry', 'awaiting_admission', 'joined'].includes(event.status)))
      return { warning: 'pending' };
    return null;
  }

  function sanitizeSchedule(raw, now) {
    if (!raw || (raw.uid !== null && (typeof raw.uid !== 'string' || !raw.uid.trim() || raw.uid.length > 160))) return null;
    if (!['ask', 'approved'].includes(raw.consent_mode)) return null;
    const events = [];
    const ids = new Set();
    for (const item of (Array.isArray(raw.events) ? raw.events : []).slice(0, MAX_EVENTS)) {
      const event = cleanEvent(item, now);
      if (event && !ids.has(event.id)) { ids.add(event.id); events.push(event); }
    }
    return { uid: raw.uid, consent_mode: raw.consent_mode, events: raw.uid ? events : [] };
  }

  function alarmName(id) { return PREFIX + encodeURIComponent(id); }
  function notificationName(id) { return PREFIX + 'notice:' + encodeURIComponent(id); }

  function createMeetingAlertManager(chromeApi, now = () => Date.now(), recordURL = extension.recordURL) {
    const organization = chromeApi.runtime?.getManifest?.().version_name || "";
    let operationQueue = Promise.resolve();
    const serialize = fn => (...args) => {
      const operation = operationQueue.then(() => fn(...args), () => fn(...args));
      operationQueue = operation.catch(() => {});
      return operation;
    };
    async function read() {
      const value = await chromeApi.storage.local.get(STORAGE_KEY);
      const state = value?.[STORAGE_KEY];
      return recordURL && state?.origin === recordURL.origin && state?.organization === organization ? state : null;
    }
    async function write(state) { await chromeApi.storage.local.set({ [STORAGE_KEY]: { ...state, origin: recordURL.origin, organization } }); }
    async function clearPrivateState() {
      const alarms = await chromeApi.alarms.getAll();
      await Promise.all(alarms.filter(alarm => alarm.name.startsWith(PREFIX)).map(alarm => chromeApi.alarms.clear(alarm.name)));
      const notifications = await chromeApi.notifications.getAll();
      await Promise.all(Object.keys(notifications || {}).filter(id => id.startsWith(PREFIX)).map(id => chromeApi.notifications.clear(id)));
      await chromeApi.storage.local.remove(STORAGE_KEY);
    }
    async function reconcile(state) {
      const currentTime = now();
      const events = state.events.filter(event => event.end > currentTime);
      const mayAlert = state.uid && state.consent_mode === 'ask';
      const pending = events.filter(event => ALLOWED_STATUSES.has(event.status));
      const due = [];
      const expected = new Map();
      if (mayAlert) {
        for (const event of pending) {
          if (event.alerted) continue;
          const next = Math.min(event.end, Math.max(event.start, event.retryAt || 0));
          if (next > currentTime) expected.set(alarmName(event.id), next);
          else due.push(event);
        }
      }
      const expiredCount = state.events.length - events.length;
      state.events = events;
      const allowedNotices = new Set(mayAlert ? pending.map(event => notificationName(event.id)) : []);
      const notifications = await chromeApi.notifications.getAll();
      for (const id of Object.keys(notifications || {})) {
        if (id.startsWith(PREFIX + 'notice:') && !allowedNotices.has(id)) await chromeApi.notifications.clear(id);
      }
      for (const event of due) {
        const id = notificationName(event.id);
        try {
          await chromeApi.notifications.create(id, {
            type: 'basic', iconUrl: ICON,
            title: 'Your scheduled meeting is starting',
            message: event.title ? `Starting now: ${event.title}` : 'A scheduled meeting is starting.',
            buttons: [{ title: 'Ask to join' }, { title: 'Not now' }],
            requireInteraction: true,
          });
          event.alerted = true;
          delete event.retryAt;
        } catch {
          // A temporary OS failure must not consume this alert or block another meeting.
          event.retryAt = Math.min(now() + RETRY_DELAY_MS, event.end);
          expected.set(alarmName(event.id), event.retryAt);
        }
      }
      if (due.length || expiredCount) await write(state);

      const alarms = await chromeApi.alarms.getAll();
      const existingAlarms = new Map(alarms.map(alarm => [alarm.name, alarm]));
      for (const alarm of alarms) {
        const expectedTime = expected.get(alarm.name);
        if (alarm.name.startsWith(PREFIX) && (expectedTime === undefined || alarm.scheduledTime !== expectedTime)) {
          await chromeApi.alarms.clear(alarm.name);
          existingAlarms.delete(alarm.name);
        }
      }
      for (const [name, time] of expected) if (existingAlarms.get(name)?.scheduledTime !== time) {
        await chromeApi.alarms.create(name, { when: time });
      }
      return state;
    }
    async function publish(raw) {
      if (!recordURL) return false;
      const parsed = sanitizeSchedule(raw, now());
      if (!parsed) return false;
      let old = await read();
      if (old?.uid !== parsed.uid || parsed.uid === null) {
        await clearPrivateState();
        old = { uid: parsed.uid, consent_mode: parsed.consent_mode, events: [] };
      }
      const previous = new Map((old.events || []).map(event => [event.id, event]));
      parsed.events = parsed.events.map(event => {
        const prior = previous.get(event.id);
        if (prior?.retryAt && prior.start === event.start) event.retryAt = prior.retryAt;
        return prior ? { ...event, alerted: Boolean(prior.alerted), dismissedNotice: prior.dismissedNotice, noticeTab: prior.noticeTab, noticeUntil: prior.noticeUntil } : event;
      });
      parsed.updatedAt = now();
      await write(parsed);
      await reconcile(parsed);
      return true;
    }
    async function wake(alarm) {
      if (alarm && !alarm.name.startsWith(PREFIX)) return;
      const state = await read();
      if (state) await reconcile(state);
      else await clearPrivateState();
    }
    async function notificationAction(notificationId, actionIndex) {
      if (!notificationId.startsWith(PREFIX + 'notice:')) return;
      if (actionIndex === 0 || actionIndex === undefined) {
        const encodedId = notificationId.slice((PREFIX + 'notice:').length);
        let eventId;
        try { eventId = decodeURIComponent(encodedId); } catch { return; }
        if (!eventId) return;
        const current = await read();
        if (!current?.uid || current.consent_mode !== 'ask' || !(current.events || []).some(event => event.id === eventId && ALLOWED_STATUSES.has(event.status) && event.alerted && event.end > now())) {
          await chromeApi.notifications.clear(notificationId);
          return;
        }
        await chromeApi.tabs.create({
          url: `${extension.schedulePage(recordURL).href}#calendar-meeting=${encodeURIComponent(eventId)}`,
          active: true,
        });
      }
      await chromeApi.notifications.clear(notificationId);
    }
    // No calendar title, attendees, or raw meeting link is returned to the content script.
    async function roomState(senderURL, tabId, dismissedId, attending = false, dismissedKind) {
      const parser = globalThis.MeetingParser ?? require('./parser.js');
      const meeting = parser.parseMeetingURL(senderURL);
      if (!meeting || !Number.isInteger(tabId)) return null;
      const state = await read(), time = now();
      if (!state?.uid || !state.updatedAt) return null;
      const url = new URL(meeting.url);
      const room = url.hostname + url.pathname.replace(/\/$/, '');
      const eligible = state.events.filter(e => e.roomKey && e.start <= time + 180000 && time < e.end);
      const matches = [];
      for (const event of eligible) {
        const bytes = new TextEncoder().encode(event.id + '\0' + room);
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') === event.roomKey) matches.push(event);
      }
      if (!matches.length) return null;
      // Closing the workspace stops fresh receipts. Keep a known attempted or declined
      // occurrence quiet until it ends, without offering an action from stale state.
      if (time - state.updatedAt > 30000) {
        return matches.some(event => !ALLOWED_STATUSES.has(event.status)) ? { managed: true } : null;
      }
      if (matches.length !== 1) return { managed: true };
      const event = matches[0];
      const notice = attending && roomNotice(event, time, state.consent_mode);
      if (notice) {
        const kind = notice.failure || notice.warning;
        if (dismissedId === event.id && (!dismissedKind || dismissedKind === kind)) {
          event.dismissedNotice = kind;
          await write(state);
        }
        if (event.dismissedNotice !== kind && (!event.noticeUntil || time >= event.noticeUntil || event.noticeTab === tabId)) {
          event.noticeTab = tabId;
          event.noticeUntil = time + 12000;
          await write(state);
          return { id: event.id, ...notice };
        }
      }
      return { managed: true };
    }
    return {
      roomState: serialize(roomState),
      publish: serialize(publish),
      wake: serialize(wake),
      notificationAction: serialize(notificationAction),
      clearPrivateState: serialize(clearPrivateState),
      reconcile: serialize(reconcile),
    };
  }

  async function runRecorderShortcut(chromeApi, command, recordURL) {
    const actions = {
      'recorder-start-stop': 'stop',
      'recorder-pause-resume': 'pause',
      'recorder-cancel': 'cancel',
    };
    if (!recordURL || !Object.hasOwn(actions, command)) return;
    const action = actions[command];
    const urlPattern = extension.hostPattern(recordURL);
    const tabs = (await chromeApi.tabs.query({ url: urlPattern }))
      .filter(tab => !tab.discarded && typeof tab.id === 'number' && extension.isRecorderPage(tab.url, recordURL));
    const send = (tab, action) => chromeApi.tabs.sendMessage(
      tab.id, { type: 'REEL_RECORDER_SHORTCUT', action }, { frameId: 0 },
    ).catch(() => false);
    const states = await Promise.all(tabs.map(tab => send(tab, 'active')));
    const recordingTabs = tabs.filter((_, index) => states[index] === true);
    // In the event of multiple captures, use a window's own controls to choose which one to change.
    if (recordingTabs.length > 1) return;
    const [recording] = recordingTabs;
    if (recording) {
      if (action === 'cancel') await activateRecorder(chromeApi, recording);
      await send(recording, action);
    } else if (action === 'stop') {
      const recent = tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
      if (!recent) {
        await chromeApi.tabs.create({ url: recordURL.href, active: true });
      } else {
        await activateRecorder(chromeApi, recent);
        await send(recent, 'open');
      }
    }
  }

  async function activateRecorder(chromeApi, tab) {
    await chromeApi.tabs.update(tab.id, { active: true });
    await chromeApi.windows.update(tab.windowId, { focused: true });
  }

  // Both ports are bound to an individual top-level document. Never broadcast
  // to other Meet tabs, or let a second recorder retrieve an earlier session.
  function bridgeMeetCaptions(chromeApi, recorder, recordURL) {
    if (recorder.name !== 'REEL_MEET_CAPTIONS') return;
    const sender = recorder.sender;
    if (sender?.id !== chromeApi.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) ||
        !extension.isCaptionRecorder(sender.url, recordURL)) return recorder.disconnect();
    let target, recordingId, closed = false;
    function close() {
      if (closed) return;
      closed = true;
      target?.disconnect();
      recorder.disconnect();
    }
    recorder.onDisconnect.addListener(close);
    recorder.onMessage.addListener(async message => {
      if (closed) return;
      try {
        if (message.action === 'start' && !recordingId) {
          recordingId = message.recordingId;
          if (typeof recordingId !== 'string' || !/^[a-f0-9-]{36}$/i.test(recordingId) ||
              typeof message.roomCode !== 'string' || !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(message.roomCode)) return close();
          const parser = globalThis.MeetingParser ?? require('./parser.js');
          const tabs = await chromeApi.tabs.query({ url: 'https://meet.google.com/*' });
          if (closed) return;
          const matches = tabs.filter(tab => {
            const meeting = parser.parseMeetingURL(tab.url);
            return !tab.discarded && tab.incognito === sender.tab.incognito &&
              meeting?.provider === 'google-meet' && new URL(meeting.url).pathname === '/' + message.roomCode;
          });
          if (matches.length !== 1) return close();
          target = chromeApi.tabs.connect(matches[0].id, { name: recorder.name, frameId: 0 });
          target.onDisconnect.addListener(close);
          target.onMessage.addListener(result => {
            if (!closed && result.recordingId === recordingId) recorder.postMessage(result);
          });
        } else if (!target || message.recordingId !== recordingId ||
                   !['pause', 'resume', 'stop', 'discard'].includes(message.action)) return close();
        target.postMessage(message);
      } catch { close(); }
    });
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { bridgeMeetCaptions, createMeetingAlertManager, runRecorderShortcut, sanitizeSchedule };
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onConnect.addListener(port => bridgeMeetCaptions(chrome, port, extension.recordURL));
    globalThis.ReelExtension.installCurrentTabManager(chrome, extension.recordURL);
    const manager = createMeetingAlertManager(chrome);
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type === 'REEL_ROOM_STATE' && sender.id === chrome.runtime.id && sender.frameId === 0) {
        manager.roomState(sender.url, sender.tab?.id, message.dismissedId, message.attending === true, message.dismissedKind).then(sendResponse, () => sendResponse(null));
        return true;
      }
      if (message?.type !== 'REEL_MEETING_SCHEDULE' || sender.id !== chrome.runtime.id || sender.frameId !== 0 || !extension.isSchedulePage(sender.url, extension.recordURL)) return false;
      manager.publish(message).then(sendResponse, () => sendResponse(false));
      return true;
    });
    chrome.alarms.onAlarm.addListener(alarm => { manager.wake(alarm); });
    chrome.notifications.onButtonClicked.addListener((id, index) => { manager.notificationAction(id, index); });
    chrome.notifications.onClicked.addListener(id => { manager.notificationAction(id, 0); });
    chrome.runtime.onStartup.addListener(() => { manager.wake(); });
    chrome.runtime.onInstalled.addListener(() => { manager.wake(); });
    chrome.commands?.onCommand.addListener(command => {
      void runRecorderShortcut(chrome, command, extension.recordURL).catch(() => {});
    });
  }
})();
