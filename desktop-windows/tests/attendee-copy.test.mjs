import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAttendeeCopyDelivery } from '../src/attendee-copy.mjs';

const calendar = {calendar_id:'calendar', event_id:'event', occurrence_start:'2026-12-07T10:00:00Z'};
const ids = ['0123456789abcdef0123456789abcdef', '0123456789abcdef0123456789abcdee'];
const video = Buffer.from('fakeftyp');
const sessionURL = 'https://storage.googleapis.com/upload/storage/v1/b/bucket/o?uploadType=resumable&upload_id=opaque';

async function fixture(t, fetcher) {
  const dir = await mkdtemp(join(tmpdir(), 'reel-attendee-copy-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const file = join(dir, 'meeting.mp4');
  await writeFile(file, video);
  const profile = {userID:'member',email:'member@example.test'};
  const entries = ids.map(id => ({recordingID:ids[0], id, calendar, retryAt:0, status:'pending'}));
  let time = 0;
  const store = {
    getTakePath({id, takeID}) { assert.equal(id, ids[0]); assert.ok(ids.includes(takeID)); return file; },
    listAttendeeCopies(owner) { assert.equal(owner, profile.userID); return entries; },
    withRecordingLock(_args, action) { return action(); },
    async saveAttendeeCopy({id,result}) { Object.assign(entries.find(entry => entry.id === id), result); }
  };
  const delivery = createAttendeeCopyDelivery({auth:{getProfile:()=>profile,getIdToken:async()=> 'firebase-token',onStateChange:()=>()=>{}},
    store, serviceURL:'https://meetings.example.test', fetch:fetcher, now:() => time});
  t.after(() => delivery.dispose());
  return {entries, resume:delivery.resume, advance:() => { time += 301_000; }};
}

test('shares every finalized take using its stable identity and never attaches the owner token to media', async t => {
  const requests = [];
  const {entries, resume} = await fixture(t, async (url, request) => {
    if (request.method === 'PUT') {
      assert.equal(url, sessionURL);
      assert.equal(request.headers.Authorization, undefined);
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers['Content-Type'], 'video/mp4');
      assert.equal(request.headers['Content-Length'], String(video.length));
      assert.deepEqual(Buffer.from(await request.body.arrayBuffer()), video);
      return new Response('OK');
    }
    assert.equal(url, 'https://meetings.example.test/calendar/attendee-copy');
    assert.equal(request.headers.Authorization, 'Bearer firebase-token');
    const body = JSON.parse(request.body);
    assert.deepEqual(body.calendar, calendar);
    assert.equal(body.attendees, undefined);
    requests.push(body);
    return Response.json(body.action === 'prepare' ? {status:'upload_required',upload_url:sessionURL}
      : {status:'delivered',delivered_count:2});
  });
  await resume();
  await resume();
  assert.deepEqual(requests.map(({action,recording_id})=>[action,recording_id]), [
    ['prepare','01234567-89ab-cdef-0123-456789abcdef'], ['complete','01234567-89ab-cdef-0123-456789abcdef'],
    ['prepare','01234567-89ab-cdef-0123-456789abcdee'], ['complete','01234567-89ab-cdef-0123-456789abcdee']
  ]);
  assert.deepEqual(entries.map(copy=>[copy.status,copy.deliveredCount]), [['delivered',2],['delivered',2]]);
});

test('rejects untrusted upload destinations and retries only after the saved delay', async t => {
  let requests = 0;
  const {entries,resume,advance} = await fixture(t, async (_url, request) => {
    assert.equal(request.method, 'POST');
    requests++;
    return requests === 1 ? Response.json({status:'upload_required',upload_url:sessionURL.replace('storage.googleapis.com','other.example.test')})
      : Response.json({status:'attendance_unavailable',retryable:false});
  });
  await resume();
  assert.equal(entries[0].status, 'failed');
  assert.equal(entries[1].status, 'attendance_unavailable');
  await resume();
  assert.equal(requests, 2);
  advance();
  await resume();
  assert.equal(requests, 3);
  assert.equal(entries[0].status, 'attendance_unavailable');
});

test('preserves confirmed recipients while retrying the same provisional receipt', async t => {
  let attempts = 0;
  const {entries, resume, advance} = await fixture(t, async (_url, request) => {
    assert.equal(request.method, 'POST');
    const body = JSON.parse(request.body);
    if (body.recording_id.endsWith('abcdee')) return Response.json({status:'unsupported'});
    attempts++;
    return Response.json(attempts === 1 ? {status:'partially_delivered', delivered_count:1, retryable:true, retry_after_seconds:180}
      : {status:'delivered', delivered_count:2});
  });
  await resume();
  assert.equal(entries[0].status, 'partially_delivered');
  assert.equal(entries[0].deliveredCount, 1);
  assert.equal(entries[0].retryAt, 180_000);
  await resume();
  assert.equal(attempts, 1);
  advance();
  await resume();
  assert.equal(entries[0].status, 'delivered');
  assert.equal(entries[0].deliveredCount, 2);
  assert.equal(entries[0].retryAt, null);
});
