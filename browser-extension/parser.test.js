const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMeetingURL, shouldPrompt } = require('./parser.js');
const { recordPage, isRecordPage, isSchedulePage } = require('./organization.js');

test('accepts supported meeting URLs and retains valid query/passcode data', () => {
  const meeting = parseMeetingURL('https://us05web.zoom.us/j/123456789?pwd=abc%2B123');
  assert.equal(meeting.provider, 'zoom');
  assert.equal(new URL(meeting.url).searchParams.get('pwd'), 'abc+123');
});

test('trusts the exact configured record origin and routes', () => {
  const recordURL = recordPage({ homepage_url: 'http://localhost:5000' });
  assert.equal(recordURL.href, 'http://localhost:5000/record');
  assert.ok(isRecordPage('http://localhost:5000/record?mode=meeting', recordURL));
  assert.ok(isRecordPage('http://localhost:5000/record.html', recordURL));
  assert.ok(!isRecordPage('http://localhost:6000/record', recordURL));
  assert.ok(!isRecordPage('http://localhost:5000/record-unrelated', recordURL));
  assert.ok(!isRecordPage('https://elsewhere.example/record', recordURL));
  for (const homepage_url of [undefined, 'http://tenant.example', 'https://user@tenant.example', 'https://tenant.example/path']) {
    assert.equal(recordPage({ homepage_url }), null);
  }
});

test('canonicalizes the current Google Meet /meet/ route and preserves its query', () => {
  const meeting = parseMeetingURL('https://meet.google.com/meet/jrf-rewx-zea?authuser=2');
  assert.equal(meeting.provider, 'google-meet');
  assert.equal(meeting.url, 'https://meet.google.com/jrf-rewx-zea?authuser=2');
});

test('rejects unrelated, deceptive, non-HTTPS, and non-meeting provider pages', () => {
  for (const url of [
    'https://meet.google.com.evil.test/abc-defg-hij',
    'http://meet.google.com/abc-defg-hij',
    'https://meet.google.com/',
    'https://zoom.us/profile',
    'https://zoom.us/j/not-a-number',
    'https://zoom.us/j/123456789012',
    'https://user@meet.google.com/abc-defg-hij',
    'https://meet.google.com:8443/abc-defg-hij',
    'https://meet.google.com/abc-defg-hij#fragment',
    'https://teams.microsoft.com/_#/calendar',
    'https://teams.microsoft.com/l/meetup-join/19%3Ameeting',
    'https://teams.live.com/meeting-options/abc'
  ]) assert.equal(parseMeetingURL(url), null, url);
});

test('does not prompt after active join evidence', () => {
  const meeting = parseMeetingURL('https://meet.google.com/abc-defg-hij');
  assert.equal(shouldPrompt(meeting, { activelyJoined: true }), false);
  assert.equal(shouldPrompt(meeting, { activelyJoined: false }), true);
});

test('branded workspace relays only on the configured Notetaker route', () => {
  const recorder = recordPage({homepage_url:'https://record.example'});
  const manifest = {content_scripts:[{matches:['https://team.example/notetaker*'], js:['organization.js','reel-relay.js']}]};
  assert.ok(isSchedulePage('https://team.example/notetaker#meetings', recorder, manifest));
  for (const url of ['https://team.example/notetaker-clone', 'https://team.example/record', 'https://other.example/notetaker']) {
    assert.equal(isSchedulePage(url, recorder, manifest), false);
  }
  assert.equal(isSchedulePage('https://team.example/notetaker', recorder, {}), false);
});

test('branded recorder entry keeps the configured path for tab capture and shortcuts', () => {
  const { currentTabRecordPage, isRecorderPage } = require('./organization.js');
  const recorder = recordPage({
    homepage_url: 'https://tools.northwind.example/recorder/capture',
    content_scripts: [{ matches: ['https://tools.northwind.example/recorder/capture*'], js: ['organization.js', 'reel-relay.js'] }],
  });
  assert.equal(currentTabRecordPage(recorder), 'https://tools.northwind.example/recorder/capture?source=tab&entry=extension');
  assert.ok(isRecorderPage('https://tools.northwind.example/recorder/capture?source=tab', recorder));
  assert.equal(isRecorderPage('https://tools.northwind.example/recorder/capture-copy', recorder), false);
  assert.equal(isRecorderPage('https://record.northwind.example/record', recorder), false);
});
