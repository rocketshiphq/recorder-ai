const test = require('node:test');
const assert = require('node:assert/strict');
const { createMeetingAlertManager, runRecorderShortcut } = require('./background.js');
const { recordPage } = require('./organization.js');

test('Recorder shortcuts act only on one recording in the configured organization', async () => {
  const recordURL = recordPage({ homepage_url: 'https://record.northwind.example' });
  const calls = [];
  const active = new Set([2]);
  const tabs = [
    { id: 1, url: recordURL.href, windowId: 7, lastAccessed: 10 },
    { id: 2, url: new URL('/record.html', recordURL).href, windowId: 8, lastAccessed: 20 },
    { id: 3, url: 'https://other.example/record', windowId: 9 },
    { id: 4, url: new URL('/notetaker', recordURL).href, windowId: 10 },
    { id: 5, url: new URL('/record-other', recordURL).href, windowId: 11 },
  ];
  const api = {
    tabs: {
      async query({ url }) { assert.equal(url, 'https://record.northwind.example/record*'); return tabs; },
      async create(info) { calls.push(['create', info]); },
      async update(id, info) { calls.push(['tab', id, info]); },
      async sendMessage(id, { action }, { frameId }) {
        assert.equal(frameId, 0);
        calls.push([action, id]);
        return action === 'active' && active.has(id);
      },
    },
    windows: { async update(id, info) { calls.push(['window', id, info]); } },
  };
  await runRecorderShortcut(api, 'recorder-pause-resume', recordURL);
  assert.deepEqual(calls.splice(0), [['active', 1], ['active', 2], ['pause', 2]]);
  await runRecorderShortcut(api, 'recorder-start-stop', recordURL);
  assert.deepEqual(calls.splice(0), [['active', 1], ['active', 2], ['stop', 2]]);
  await runRecorderShortcut(api, 'recorder-cancel', recordURL);
  assert.deepEqual(calls.splice(0), [
    ['active', 1], ['active', 2], ['tab', 2, { active: true }], ['window', 8, { focused: true }], ['cancel', 2],
  ]);
  active.add(1);
  await runRecorderShortcut(api, 'recorder-start-stop', recordURL);
  assert.deepEqual(calls.splice(0), [['active', 1], ['active', 2]]);
  active.clear();
  await runRecorderShortcut(api, 'recorder-start-stop', recordURL);
  assert.deepEqual(calls.splice(0), [
    ['active', 1], ['active', 2], ['tab', 2, { active: true }], ['window', 8, { focused: true }], ['open', 2],
  ]);
  tabs.length = 0;
  await runRecorderShortcut(api, 'recorder-start-stop', recordURL);
  assert.deepEqual(calls, [['create', { url: recordURL.href, active: true }]]);
});

function harness(initialNow = Date.parse('2026-10-30T12:00:00Z')) {
  let now = initialNow;
  let state = {};
  const recordURL = recordPage({ homepage_url: 'https://record.northwind.example' });
  const alarms = new Map();
  const notifications = new Map();
  const openedTabs = [];
  const api = {
    storage: { local: {
      async get(key) { return { [key]: state[key] }; },
      async set(value) { Object.assign(state, value); },
      async remove(key) { delete state[key]; },
    } },
    alarms: {
      async getAll() { return [...alarms.values()]; },
      async create(name, info) { alarms.set(name, { name, scheduledTime: info.when }); },
      async clear(name) { return alarms.delete(name); },
    },
    notifications: {
      async getAll() { return Object.fromEntries([...notifications.keys()].map(id => [id, true])); },
      async create(id, options) { notifications.set(id, options); return id; },
      async clear(id) { return notifications.delete(id); },
    },
    tabs: { async create(info) { openedTabs.push(info); } },
  };
  return { manager: createMeetingAlertManager(api, () => now, recordURL), api, alarms, notifications, openedTabs, state, setNow(value) { now = value; } };
}

const event = (id, start, overrides = {}) => ({
  id, title: 'Private planning meeting', start: new Date(start).toISOString(),
  end: new Date(start + 45 * 60_000).toISOString(), status: 'scheduled', ...overrides,
});
const schedule = (uid, events, consent_mode = 'ask') => ({ type: 'REEL_MEETING_SCHEDULE', uid, events, consent_mode });

test('ask mode schedules start alarm; due alert dedupes and opens only the Reel consent route after click', async () => {
  const h = harness();
  const start = Date.parse('2026-10-30T12:05:00Z');
  const raw = schedule('user-a', [event('event-1', start)]);
  await h.manager.publish(raw);
  assert.equal(h.alarms.size, 1);
  h.setNow(start);
  await h.manager.wake({ name: 'reel-meeting:event-1' });
  assert.equal(h.notifications.size, 1);
  await h.manager.wake({ name: 'reel-meeting:event-1' });
  assert.equal(h.notifications.size, 1, 'one notification per event');
  const noticeId = [...h.notifications.keys()][0];
  assert.match(h.notifications.get(noticeId).title, /Your scheduled meeting is starting/);
  assert.equal(h.openedTabs.length, 0, 'alert alone never opens or approves a meeting');
  await h.manager.notificationAction(noticeId, 0);
  assert.equal(h.openedTabs[0].url, 'https://record.northwind.example/notetaker#calendar-meeting=event-1');
});

test('a failed due notification retries on an alarm without blocking other due alerts', async () => {
  const h = harness();
  const create = h.api.notifications.create;
  let failedOnce = false;
  h.api.notifications.create = async (...args) => {
    if (args[0].endsWith(':retry-event') && !failedOnce) {
      failedOnce = true;
      throw new Error('temporary notification failure');
    }
    return create(...args);
  };
  const start = Date.parse('2026-10-30T11:55:00Z');
  const raw = schedule('user-a', [event('retry-event', start), event('other-event', start)]);

  await h.manager.publish(raw);
  assert.equal(h.notifications.size, 1, 'another due event is still delivered after one failure');
  assert.ok(h.notifications.has('reel-meeting:notice:other-event'));
  const retryAlarm = h.alarms.get('reel-meeting:retry-event');
  assert.ok(retryAlarm, 'a failed due event needs a future wake to retry');
  const failed = h.state.reelMeetingAlertState.events.find(item => item.id === 'retry-event');
  const delivered = h.state.reelMeetingAlertState.events.find(item => item.id === 'other-event');
  assert.equal(failed.alerted, false, 'failed creation must not consume the alert');
  assert.equal(delivered.alerted, true, 'successful creation is persisted as delivered');

  assert.equal(retryAlarm.scheduledTime, Date.parse('2026-10-30T12:01:00Z'));
  await h.manager.publish(raw);
  assert.equal(h.notifications.size, 1, 'a calendar refresh must respect the retry delay');
  h.setNow(retryAlarm.scheduledTime);
  await h.manager.wake({ name: retryAlarm.name });
  assert.equal(h.notifications.size, 2, 'the retry alarm delivers the failed due event');
  assert.equal(h.state.reelMeetingAlertState.events.find(item => item.id === 'retry-event').alerted, true);
  assert.equal(h.alarms.has(retryAlarm.name), false, 'successful delivery removes its retry alarm');
});

test('a failed alert stops retrying when consent changes or the meeting ends', async () => {
  const start = Date.parse('2026-10-30T12:00:00Z');
  const h = harness(start);
  let attempts = 0;
  h.api.notifications.create = async () => { attempts++; throw new Error('unavailable'); };
  const events = [event('short', start, { end: new Date(start + 15_000).toISOString() })];
  await h.manager.publish(schedule('user-a', events));
  assert.equal(h.alarms.get('reel-meeting:short').scheduledTime, start + 15_000);
  await h.manager.publish(schedule('user-a', events, 'approved'));
  assert.equal(h.alarms.size, 0);
  h.setNow(start + 15_000);
  await h.manager.wake();
  assert.equal(attempts, 1);
  assert.deepEqual(h.state.reelMeetingAlertState.events, []);
});

test('unconfigured and repointed extensions discard alerts and cached data from a previous deployment', async () => {
  const h = harness();
  const raw = schedule('user-a', [event('active', Date.parse('2026-10-30T11:55:00Z'))]);
  for (const recordURL of [null, recordPage({ homepage_url: 'https://record.contoso.example' })]) {
    await h.manager.publish(raw);
    const noticeId = [...h.notifications.keys()][0];
    assert.ok(noticeId);
    const updated = createMeetingAlertManager(h.api, undefined, recordURL);
    await updated.notificationAction(noticeId, 0);
    assert.equal(h.openedTabs.length, 0);
    await updated.wake();
    assert.deepEqual(h.state, {});
    assert.equal(h.alarms.size, 0);
    assert.equal(h.notifications.size, 0);
    if (!recordURL) assert.equal(await updated.publish(raw), false);
  }
});

test('approved mode creates no alarms or alerts; changing back to ask can alert an active meeting', async () => {
  const h = harness();
  const start = Date.parse('2026-10-30T11:55:00Z');
  const meeting = event('event-2', start);
  await h.manager.publish(schedule('user-a', [meeting], 'approved'));
  assert.equal(h.alarms.size, 0);
  assert.equal(h.notifications.size, 0);
  await h.manager.publish(schedule('user-a', [meeting], 'ask'));
  assert.equal(h.notifications.size, 1);
});

test('UID switch clears prior alarms, notifications, and cached private titles', async () => {
  const h = harness();
  await h.manager.publish(schedule('user-a', [event('old-event', Date.parse('2026-10-30T11:55:00Z'))]));
  assert.equal(h.notifications.size, 1);
  assert.match(JSON.stringify(h.state), /Private planning meeting/);
  await h.manager.publish(schedule('user-b', [event('new-event', Date.parse('2026-10-30T12:20:00Z'), { title: 'New account meeting' })]));
  assert.equal(h.notifications.size, 0);
  assert.deepEqual([...h.alarms.keys()], ['reel-meeting:new-event']);
  assert.doesNotMatch(JSON.stringify(h.state), /Private planning meeting/);
  assert.match(JSON.stringify(h.state), /user-b/);
});

test('moved, cancelled, and removed meetings clear or reschedule alarms', async () => {
  const h = harness();
  const start = Date.parse('2026-10-30T12:10:00Z');
  await h.manager.publish(schedule('user-a', [event('event-3', start)]));
  assert.equal(h.alarms.get('reel-meeting:event-3').scheduledTime, start);
  const moved = start + 30 * 60_000;
  await h.manager.publish(schedule('user-a', [event('event-3', moved)]));
  assert.equal(h.alarms.size, 1);
  assert.equal(h.alarms.get('reel-meeting:event-3').scheduledTime, moved);
  await h.manager.publish(schedule('user-a', [event('event-3', moved, { status: 'cancelled' })]));
  assert.equal(h.alarms.size, 0);
  await h.manager.publish(schedule('user-a', [event('event-3', moved)]));
  assert.equal(h.alarms.size, 1);
  await h.manager.publish(schedule('user-a', []));
  assert.equal(h.alarms.size, 0);
});

test('same-origin organization replacement clears cached private meeting titles', async () => {
  const h = harness();
  let version = '0.1.0 (organization-a)';
  h.api.runtime = { getManifest: () => ({ version_name: version }) };
  const recordURL = recordPage({ homepage_url: 'https://record.northwind.example' });
  const original = createMeetingAlertManager(h.api, () => Date.parse('2026-10-30T12:00:00Z'), recordURL);
  await original.publish(schedule('shared-user', [event('private-event', Date.parse('2026-10-30T11:55:00Z'))]));
  assert.equal(h.notifications.size, 1);
  version = '0.1.0 (organization-b)';
  const replacement = createMeetingAlertManager(h.api, () => Date.parse('2026-10-30T12:00:00Z'), recordURL);
  await replacement.wake();
  assert.equal(h.notifications.size, 0);
  assert.equal(h.alarms.size, 0);
  assert.doesNotMatch(JSON.stringify(h.state), /Private planning meeting/);
});

test('only a fresh, unique, matching room gets a denial fallback and dismissal survives refresh', async () => {
  const { createHash } = require('node:crypto');
  const h = harness();
  const now = Date.parse('2026-10-30T12:00:00Z');
  const url = 'https://meet.google.com/abc-defg-hij?authuser=1';
  const failed = id => event(id, now, {
    status: 'failed', failed_at: new Date(now).toISOString(), failure_category: 'lobby_denied',
    room_key: createHash('sha256').update(id + '\0meet.google.com/abc-defg-hij').digest('hex'),
  });
  const a = failed('first');
  await h.manager.publish(schedule('owner', [a], 'approved'));
  assert.equal(h.notifications.size, 0);
  assert.deepEqual(await h.manager.roomState(url, 3, undefined, true), { id: 'first', failure: 'lobby_denied' });
  assert.deepEqual(await h.manager.roomState(url, 4, undefined, true), {managed:true});
  assert.equal(await h.manager.roomState('https://meet.google.com/xyz-abcd-efg', 4), null);
  await h.manager.publish(schedule('owner', [a, failed('second')]));
  assert.deepEqual(await h.manager.roomState(url, 3, undefined, true), { managed: true });
  await h.manager.publish(schedule('owner', [a]));
  await h.manager.roomState(url, 3, a.id, true);
  await h.manager.publish(schedule('owner', [a]));
  assert.deepEqual(await h.manager.roomState(url, 4, undefined, true), { managed: true });
  h.setNow(now + 31000);
  assert.deepEqual(await h.manager.roomState(url, 4, undefined, true), { managed: true });
  assert.equal(await h.manager.roomState('https://meet.google.com/xyz-abcd-efg', 4), null);
  await h.manager.publish(schedule('owner', [a]));
  h.setNow(now + 182000);
  await h.manager.publish(schedule('newOwner', [a]));
  assert.deepEqual(await h.manager.roomState(url, 4, undefined, true), { managed: true });
});

test('attended calls warn after one minute, distinguish silent or stale capture and gate technical recovery on server permission', async () => {
  const h = harness();
  const now = Date.parse('2026-10-30T12:00:00Z');
  const url = 'https://meet.google.com/abc-defg-hij';
  const id = 'a'.repeat(64);
  const room_key = require('node:crypto').createHash('sha256').update(id + '\0meet.google.com/abc-defg-hij').digest('hex');
  async function read(status, fields = {}, attending = true) {
    await h.manager.publish(schedule('owner', [event(id, now, {room_key, status, ...fields})], 'approved'));
    return h.manager.roomState(url, 1, undefined, attending);
  }
  h.setNow(now + 59999);
  assert.deepEqual(await read('awaiting_admission'), {managed:true});
  h.setNow(now + 60000);
  assert.deepEqual(await read('scheduled', {capture_provider:'cloud'}), {id, warning:'pending'});
  assert.deepEqual(await read('scheduled', {capture_provider:'desktop'}), {managed:true});
  for (const status of ['dispatching','requesting_entry','awaiting_admission','joined']) {
    assert.deepEqual(await read(status), {id, warning:'pending'});
  }
  assert.deepEqual(await read('awaiting_admission', {}, false), {managed:true});
  await h.manager.roomState(url, 1, id, true, 'pending');
  assert.deepEqual(await read('joined'), {managed:true});
  assert.deepEqual(await read('recording'), {managed:true});
  assert.deepEqual(await read('recording', {audio_warning:'prolonged_silence'}), {id, warning:'prolonged_silence'});
  assert.deepEqual(await read('recording', {capture_stale:true,local_fallback_allowed:true}), {id, warning:'capture_stale'});
  const sharedFailure = {failed_at:new Date(now).toISOString(), local_fallback_allowed:true};
  assert.deepEqual(await read('failed', sharedFailure), {id, warning:'failed'});
  assert.deepEqual(await read('failed', sharedFailure, false), {managed:true});
  assert.deepEqual(await read('failed', {...sharedFailure,failed_at:new Date(now-180000).toISOString()}), {managed:true});
  assert.deepEqual(await read('failed'), {managed:true});
  for (const failure of ['auth','startup','capture_interrupted']) {
    const fields = {failure_category:failure, failed_at:new Date(now+60000).toISOString()};
    assert.deepEqual(await read('failed', fields), {id, warning:failure});
    fields.local_fallback_allowed = true;
    assert.deepEqual(await read('failed', fields, false), {managed:true});
    assert.deepEqual(await read('failed', fields), {id, failure});
    assert.deepEqual(await read('failed', {...fields,continuation_status:'begun'}), {managed:true});
  }
  assert.deepEqual(h.openedTabs, []);
});

test('closing the workspace never reoffers a handled occurrence and expires at its end', async () => {
  const { createHash } = require('node:crypto');
  const h = harness();
  const now = Date.parse('2026-10-30T12:00:00Z');
  const url = 'https://meet.google.com/abc-defg-hij';
  const id = 'handled';
  const room_key = createHash('sha256').update(id + '\0meet.google.com/abc-defg-hij').digest('hex');
  for (const status of ['declined', 'awaiting_admission', 'recording', 'completed', 'failed', 'scheduled']) {
    h.setNow(now);
    await h.manager.publish(schedule('owner', [event(id, now, {room_key, status})]));
    h.setNow(now + 31000);
    assert.deepEqual(await h.manager.roomState(url, 5, undefined, true), status === 'scheduled' ? null : {managed:true});
  }
  h.setNow(now);
  await h.manager.publish(schedule('owner', [event(id, now, {room_key, status:'failed'})]));
  h.setNow(now + 46 * 60000);
  assert.equal(await h.manager.roomState(url, 5, undefined, true), null);
  await h.manager.publish(schedule(null, []));
  assert.equal(await h.manager.roomState(url, 5, undefined, true), null);
});

test('caption bridge pins a trusted recorder to one Meet tab and disconnects both ends', async () => {
  const { bridgeMeetCaptions } = require('./background.js');
  const recordURL = recordPage({ homepage_url: 'https://record.northwind.example' });
  const recordingId = '65d98656-4b3f-4ba2-adc8-9a5733c796d5';
  const start = { action: 'start', recordingId, roomCode: 'abc-defg-hij', startedAt: Date.now() };
  const makePort = (sender = {}) => ({
    name: 'REEL_MEET_CAPTIONS', sender: { id: 'extension', frameId: 0, tab: { id: 3 }, url: recordURL.href, ...sender },
    onMessage: { addListener(fn) { this.receive = fn; } },
    onDisconnect: { addListener(fn) { this.close = fn; } },
    sent: [], postMessage(message) { this.sent.push(message); }, disconnect() { this.closed = true; },
  });
  const target = makePort();
  const tabs = [{ id: 8, url: 'https://meet.google.com/meet/abc-defg-hij?authuser=2' },
    { id: 9, url: 'https://meet.google.com/xyz-defg-hij' }];
  const api = { runtime: { id: 'extension' }, tabs: { query: async () => tabs, connect(id, options) {
    assert.equal(id, 8);
    assert.deepEqual(options, { name: target.name, frameId: 0 });
    return target;
  } } };
  for (const sender of [{ id: 'another' }, { frameId: 1 }, { url: 'https://other.example/record' },
    { url: 'https://record.northwind.example/notetaker' }]) {
    const denied = makePort(sender);
    bridgeMeetCaptions(api, denied, recordURL);
    assert.equal(denied.closed, true);
  }
  const recorder = makePort();
  bridgeMeetCaptions(api, recorder, recordURL);
  await recorder.onMessage.receive(start);
  assert.deepEqual(target.sent, [start]);
  target.onMessage.receive({ recordingId: 'other', action: 'stop', turns: [] });
  assert.deepEqual(recorder.sent, []);
  target.onMessage.receive({ recordingId, action: 'start', ok: true });
  assert.equal(recorder.sent.length, 1);
  await recorder.onMessage.receive({ action: 'stop', recordingId: 'other' });
  assert.equal(target.sent.length, 1);
  assert.equal(recorder.closed && target.closed, true);
  tabs.push({ ...tabs[0], id: 10 });
  const ambiguous = makePort();
  bridgeMeetCaptions(api, ambiguous, recordURL);
  await ambiguous.onMessage.receive(start);
  assert.equal(ambiguous.closed, true);
  assert.equal(target.sent.length, 1);
});
