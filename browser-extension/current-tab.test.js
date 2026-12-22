const test = require('node:test');
const assert = require('node:assert/strict');
const { createCurrentTabManager, installCurrentTabManager, STORAGE_KEY } = require('./current-tab.js');

const recordURL = new URL('https://record.northwind.example/record');
const recorderURL = `${recordURL.href}?source=tab&entry=extension`;
const recorder = { url: recorderURL, tab: { id: 2 }, documentId: 'recorder-document', frameId: 0, id: 'extension' };
const popup = { url: 'chrome-extension://extension/popup.html', id: 'extension' };
const pop = (action, options) => ({ type: 'REEL_TAB_CAPTURE_POPUP', action, tabId: 1, ...options });
const ready = { type: 'REEL_TAB_CAPTURE_READY' };
const state = (value, extra) => ({ type: 'REEL_TAB_CAPTURE_STATE', state: value, ...extra });

function harness() {
  const calls = [];
  const tabs = new Map([[1, { id: 1, windowId: 7, url: 'https://example.org/video', active: true }]]);
  let nextTab = 2;
  let storage = {};
  const listeners = [];
  const event = { addListener() {} };
  const api = {
    runtime: { id: 'extension', getURL: name => `chrome-extension://extension/${name}`, onMessage: { addListener: fn => listeners.push(fn) } },
    storage: { session: {
      get: async () => structuredClone(storage),
      set: async values => { storage = structuredClone(values); },
    } },
    tabs: {
      get: async id => tabs.get(id),
      create: async options => {
        const tab = { ...options, id: nextTab++ };
        calls.push(['create', options]);
        tabs.set(tab.id, tab);
        return tab;
      },
      update: async (id, options) => {
        calls.push(['update', id, options]);
        if (options.active) for (const tab of tabs.values()) tab.active = false;
        Object.assign(tabs.get(id), options);
      },
      remove: async id => { tabs.delete(id); },
      sendMessage: async (...args) => {
        calls.push(['send', ...args]);
        return args[1].type === 'REEL_TAB_CAPTURE_STOP' ? { accepted: true } : true;
      },
      onUpdated: event,
      onRemoved: event,
    },
    windows: {
      get: async () => ({ focused: true }),
      update: async (...args) => { calls.push(['window', ...args]); },
    },
    tabCapture: {
      getMediaStreamId: async options => { calls.push(['mint', options]); return 'single-use-token'; },
    },
    action: { setBadgeText: async ({ text }) => { calls.push(['badge', text]); } },
    alarms: { create: async () => {}, clear: async () => {}, onAlarm: event },
  };
  const manager = createCurrentTabManager(api, recordURL);
  return { manager, api, calls, tabs, listeners, read: () => storage[STORAGE_KEY] };
}

test('serializes starts and scopes the token to the active source and ready recorder document', async () => {
  const { manager, calls, read } = harness();
  await Promise.all([
    manager.message(pop('start', { tabAudio: true }), popup),
    manager.message(pop('start', { mic: true }), popup),
  ]);
  assert.deepEqual(calls.filter(([kind]) => kind === 'create'), [
    ['create', { url: 'about:blank', active: false, pinned: true, windowId: 7 }],
  ]);
  await manager.updated(2, { status: 'complete', url: 'about:blank' });
  await manager.message(ready, { ...recorder, tab: { id: 3 } });
  assert.ok(!calls.some(([kind]) => kind === 'mint'));
  await manager.message(ready, recorder);
  await manager.message(ready, recorder);
  assert.deepEqual(calls.filter(([kind]) => kind === 'mint' || kind === 'send'), [
    ['mint', { targetTabId: 1, consumerTabId: 2 }],
    ['send', 2, { type: 'REEL_TAB_CAPTURE_START', streamId: 'single-use-token', mic: false, tabAudio: true, camera: false }, { documentId: recorder.documentId }],
  ]);
  assert.ok(!JSON.stringify(read()).includes('single-use-token'));
  assert.ok(!calls.some(([kind]) => kind === 'window'));
});

test('focuses a real mic prompt once, restores the source, and preserves stop and save after worker replacement', async () => {
  const { manager, api, calls, tabs } = harness();
  await manager.message(pop('start', { mic: true }), popup);
  await manager.message(ready, recorder);
  await manager.message(state('preparing', { micPrompt: true }), { ...recorder, documentId: 'wrong-document' });
  assert.ok(!calls.some(([kind]) => kind === 'window'));
  await manager.message(state('preparing', { micPrompt: true }), recorder);
  await manager.message(state('preparing', { micPrompt: true }), recorder);
  assert.equal(calls.filter(([kind]) => kind === 'window').length, 1);
  assert.equal(tabs.get(2).active, true);
  await manager.message(state('recording'), recorder);
  assert.equal(tabs.get(1).active, true);

  const replacement = createCurrentTabManager(api, recordURL);
  assert.equal((await replacement.message(pop('status'), popup)).state, 'recording');
  assert.equal((await replacement.message(pop('stop'), popup)).state, 'finishing');
  await replacement.message(state('saved'), recorder);
  await replacement.removed(2);
  assert.equal((await replacement.message(pop('status'), popup)).state, 'saved');
  assert.ok(calls.some(([, , message]) => message?.type === 'REEL_TAB_CAPTURE_STOP'));
});

test('cancels a native microphone prompt by closing its verified recorder', async () => {
  const { manager, api, tabs } = harness();
  await manager.message(pop('start', { mic: true }), popup);
  await manager.message(ready, recorder);
  await manager.message(state('preparing', { micPrompt: true }), recorder);
  api.tabs.sendMessage = async (_, message) => message.type === 'REEL_TAB_CAPTURE_STOP'
    ? { accepted: true, awaitingMic: true } : true;
  const stopped = await manager.message(pop('stop'), popup);
  assert.match(stopped.error, /canceled before it started/i);
  assert.equal(stopped.state, 'error');
  assert.equal(tabs.has(2), false);
  await manager.message(state('preparing', { micPrompt: false }), recorder);
  assert.equal((await manager.message(pop('status'), popup)).state, 'error');
});

test('pauses and resumes through the capture document without changing tabs', async () => {
  const { manager, calls } = harness();
  await manager.message(pop('start'), popup);
  await manager.message(ready, recorder);
  await manager.message(pop('pause'), popup);
  await manager.message(state('recording'), recorder);
  await manager.message(pop('resume'), popup);
  await manager.message(pop('pause'), popup);
  await manager.message(state('paused'), recorder);
  await manager.message(pop('pause'), popup);
  await manager.message(pop('resume'), popup);
  await manager.message(state('recording'), recorder);

  assert.deepEqual(calls.filter(([, , message]) => message?.type === 'REEL_TAB_CAPTURE_SET_PAUSED'), [
    ['send', 2, { type: 'REEL_TAB_CAPTURE_SET_PAUSED', paused: true }, { documentId: recorder.documentId }],
    ['send', 2, { type: 'REEL_TAB_CAPTURE_SET_PAUSED', paused: false }, { documentId: recorder.documentId }],
  ]);
  assert.equal((await manager.message(pop('status'), popup)).state, 'recording');
  assert.ok(!calls.some(([kind]) => kind === 'window'));
});

test('restores after mic denial while preserving a different focused window', async () => {
  for (const focused of [true, false]) {
    const { manager, api, tabs } = harness();
    api.windows.get = async () => ({ focused });
    await manager.message(pop('start', { mic: true }), popup);
    await manager.message(ready, recorder);
    await manager.message(state('preparing', { micPrompt: true }), recorder);
    await manager.message(state('error', { error: 'Microphone denied' }), recorder);
    assert.equal(tabs.get(1).active, focused);
  }
});

test('blocks remote navigation, clears blocked starts and accepts a subsequent source', async () => {
  const { manager, calls, tabs, read } = harness();
  await manager.message(pop('start'), popup);
  tabs.get(2).url = 'https://elsewhere.example/record';
  await manager.message(ready, recorder);
  assert.match(read().error, /navigated away/i);
  assert.ok(!calls.some(([kind]) => kind === 'mint'));
  assert.equal(tabs.has(2), true);
  await manager.message(pop('start'), popup);
  await manager.removed(1);
  assert.match(read().error, /source tab was closed/i);
  assert.equal(tabs.has(3), false);
  await manager.message(pop('start'), popup);
  await manager.timedOut();
  assert.match(read().error, /did not load/i);
  assert.equal(tabs.has(4), false);
});

test('registers only the exact popup and top-frame recorder route as senders', () => {
  const { api, listeners } = harness();
  installCurrentTabManager(api, recordURL);
  const [listener] = listeners;
  const ignore = () => {};
  for (const sender of [{ ...recorder, frameId: 1 }, { ...recorder, url: recordURL.href }, { ...recorder, id: 'other' }]) {
    assert.equal(listener(ready, sender, ignore), false);
  }
  assert.equal(listener(pop('start'), recorder, ignore), false);
  assert.equal(listener(ready, recorder, ignore), true);
  assert.equal(listener(pop('status'), popup, ignore), true);
});

test('toolbar waits for confirmation from the bound helper before minting a single token', async () => {
  const { manager, calls, tabs } = harness();
  await manager.message(pop('start', { setup: true, camera: true }), popup);
  await manager.message(ready, recorder);
  assert.equal(tabs.get(2).active, true);
  assert.equal(calls.find(([kind]) => kind === 'send')[2].camera, true);
  const confirm = { ...ready, confirmed: true };
  await manager.message(confirm, { ...recorder, documentId: 'other' });
  assert.ok(!calls.some(([kind]) => kind === 'mint'));
  await manager.message(confirm, recorder);
  await manager.message(confirm, recorder);
  assert.equal(calls.filter(([kind]) => kind === 'mint').length, 1);
  await manager.message(state('countdown'), recorder);
  assert.equal(tabs.get(1).active, true);
});

test('canceling setup does not share the tab', async () => {
  const { manager, calls } = harness();
  await manager.message(pop('start', { setup: true }), popup);
  await manager.message(ready, recorder);
  await manager.message(pop('stop'), popup);
  await manager.message({ ...ready, confirmed: true }, recorder);
  assert.ok(!calls.some(([kind]) => kind === 'mint'));
});

test('screen and window recording opens the native picker flow without a tab token', async () => {
  const { manager, calls } = harness();
  await manager.message(pop('screen', { mic: true, camera: true }), popup);
  assert.deepEqual(calls, [['create', { active: true, url: recordURL.href + '?source=screen&entry=extension&camera=on&mic=on&sound=off' }]]);
});
