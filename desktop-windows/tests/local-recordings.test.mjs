import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, open, writeFile, rename as fsRename } from 'node:fs/promises';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Muxer, StreamTarget } from '../../web/vendor/mp4-muxer.mjs';
import { SegmentSplitter, boxes } from '../../web/reel/fmp4.js';
import * as C from '../../web/reel/core.js';
import { createLocalRecordingStore } from '../src/local-recordings.mjs';

// These encoded bytes prove container structure and preservation, not decodability.
function media() {
  const out = { init: null, segments: [] };
  const splitter = new SegmentSplitter(bytes => { out.init = bytes; }, bytes => out.segments.push(bytes));
  const muxer = new Muxer({ target: new StreamTarget({ onData: (bytes, position) => splitter.write(bytes, position) }),
    fastStart: 'fragmented', minFragmentDuration: 4,
    video: { codec: 'avc', width: 640, height: 360 }, audio: { codec: 'aac', numberOfChannels: 2, sampleRate: 48000 } });
  const avcC = new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 4, 0x67, 0x64, 0, 0x28, 1, 0, 2, 0x68, 0xee]);
  for (let i = 0; i < 270; i++) {
    const timestamp = Math.round(i * 1e6 / 30);
    muxer.addVideoChunkRaw(new Uint8Array(17).fill(i % 256), i % 120 ? 'delta' : 'key', timestamp, 33333,
      i ? undefined : { decoderConfig: { codec: 'avc1.640028', codedWidth: 640, codedHeight: 360, description: avcC } });
    muxer.addAudioChunkRaw(new Uint8Array(9).fill(i % 256), 'key', timestamp, 33333,
      i ? undefined : { decoderConfig: { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, description: new Uint8Array([0x11, 0x90]) } });
    splitter.drain();
  }
  muxer.finalize(); splitter.drain();
  return out;
}
const encoded = media();

async function fixture(t, io) {
  const root = await mkdtemp(path.join(tmpdir(), 'reel-local-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: createLocalRecordingStore({ root, io }) };
}
async function recorded(store, ownerUserID = 'owner', meeting = null) {
  const writer = await store.begin({ ownerUserID, title: 'Weekly meeting', createdAt: '2026-11-06T12:00:00Z', meeting });
  if (meeting) await writer.appendAudio(new Uint8Array([0, 0]));
  await writer.appendInit(encoded.init);
  await Promise.all(encoded.segments.map((bytes, i) => writer.appendFragment({ index: i + 1, duration: 4, bytes })));
  return writer;
}
function nestedBox(bytes, names) {
  let region = { start: 0, size: bytes.length, header: 0 };
  for (const name of names) region = boxes(bytes, region.start + region.header, region.start + region.size).find(box => box.type === name);
  return region;
}

function verifySeekableFile(bytes) {
  const top = boxes(bytes), fragments = top.filter(box => box.type === 'moof');
  const duration = nestedBox(bytes, ['moov','mvhd']).start + 24;
  assert.ok(bytes.readUInt32BE(duration) > 0);
  assert.deepEqual(bytes.subarray(encoded.init.length, top.at(-1).start), Buffer.concat(encoded.segments));
  const index = top.at(-1);
  assert.equal(index.type, 'mfra');
  const tables = boxes(bytes, index.start + 8, bytes.length);
  assert.deepEqual(tables.map(box => box.type), ['tfra','tfra','mfro']);
  assert.equal(bytes.readUInt32BE(bytes.length - 4), index.size);
  for (const table of tables.slice(0, 2)) {
    assert.equal(bytes.readUInt32BE(table.start + 20), fragments.length);
    for (const [i, fragment] of fragments.entries()) {
      const row = table.start + 24 + i * 19;
      assert.equal(Number(bytes.readBigUInt64BE(row + 8)), fragment.start);
      assert.equal(bytes[row + 16], tables.indexOf(table) + 1);
      const traf = boxes(bytes, fragment.start + 8, fragment.start + fragment.size)
        .filter(box => box.type === 'traf')[bytes[row + 16] - 1];
      const decode = boxes(bytes, traf.start + 8, traf.start + traf.size).find(box => box.type === 'tfdt');
      assert.equal(bytes.readBigUInt64BE(row), bytes[decode.start + 8] === 1
        ? bytes.readBigUInt64BE(decode.start + 12) : BigInt(bytes.readUInt32BE(decode.start + 12)));
    }
  }
}

test('finished window captures persist automatic local processing only for an opted-in owner', async t => {
  const { store } = await fixture(t);
  const settings = { ownerUserID: 'local-owner', expectedOwnerUserID: 'local-owner', autoJoin: false,
    participantConsent: false, systemAudioConsent: false, meetingReminders: false,
    localTranscription: true, selection: { useAll: true, ids: [] } };
  await store.saveSettings(settings);
  const local = await (await recorded(store, 'local-owner', { manual: true })).finish({ durationSeconds: 9 });
  const unset = await (await recorded(store, 'other-owner', { manual: true })).finish({ durationSeconds: 9 });
  assert.equal(local.processing.transcriptionMode, 'local');
  assert.equal(store.getProcessing({ ownerUserID: 'local-owner', id: local.id }).phase, 'pending');
  assert.equal(unset.processing.transcriptionMode, undefined);
  await store.saveSettings({ ...settings, localTranscription: false });
  const optedOut = await (await recorded(store, 'local-owner', { manual: true })).finish({ durationSeconds: 9 });
  assert.equal(optedOut.processing.transcriptionMode, undefined);
});

test('streams exact fragments to an owner-generated path and persists metadata without exposing paths', async t => {
  const { root, store } = await fixture(t);
  const writer = await recorded(store, '../../owner');
  const result = await writer.finish({ durationSeconds: 9 });
  assert.strictEqual(await writer.finish({ durationSeconds: 9 }), result);
  assert.equal(result.playable, true);
  assert.deepEqual([result.width,result.height],[640,360]);
  assert.match(result.id, /^[0-9a-f]{32}$/);
  assert.equal(path.dirname(path.dirname(result.path)), root);
  assert.match(path.basename(path.dirname(result.path)), /^[0-9a-f]{64}$/);
  verifySeekableFile(await readFile(result.path));
  assert.equal((await readdir(path.dirname(result.path))).some(name => name.endsWith('.partial')), false);
  assert.deepEqual(store.list('../../owner'), [{ id: result.id, title: result.title, createdAt: result.createdAt, durationSeconds: 9 }]);
  assert.deepEqual(store.list('other'), []);
  assert.deepEqual(createLocalRecordingStore({ root }).list('../../owner'), store.list('../../owner'));
});

test('saved manual window clips keep audio for explicit transcript and share actions', async t => {
  const { store } = await fixture(t);
  const writer=await recorded(store,'owner',{manual:true});
  const saved=await writer.finish({durationSeconds:9});
  const listed=store.list('owner')[0];
  assert.equal(listed.id,saved.id);
  assert.equal(listed.manualRecording,true);
  assert.equal(listed.processing.transcriptReady,false);
  assert.equal(listed.processing.transcriptionMode,null,'A new walkthrough must leave both local and cloud choices available.');
  const processing=store.getProcessing({ownerUserID:'owner',id:saved.id});
  await store.saveProcessing({ownerUserID:'owner',id:saved.id,processing:{...processing,transcriptionMode:'local'}});
  assert.equal(store.list('owner')[0].processing.transcriptionMode,'local');
  assert.equal(store.getProcessing({ownerUserID:'owner',id:saved.id}).meeting.manual,true);
  const audio=store.getAudioInfo({ownerUserID:'owner',id:saved.id});
  assert.equal(audio.frameCount,1);
  assert.equal((await store.getShareRecord({ownerUserID:'owner',id:saved.id})).meeting,true);
});

test('rejects fragments before init, duplicated init, missing final media and oversized packets', async t => {
  const { store } = await fixture(t);
  for (const operation of [
    writer => writer.appendFragment({ index: 1, duration: 4, bytes: encoded.segments[0] }),
    async writer => { await writer.appendInit(encoded.init); await writer.appendInit(encoded.init); },
    async writer => { await writer.appendInit(encoded.init); await writer.finish({ durationSeconds: 9 }); },
    writer => writer.appendInit(new Uint8Array(16 * 1024 * 1024 + 1)),
  ]) {
    const writer = await store.begin({ ownerUserID: 'owner', title: 'Bad recording' });
    await assert.rejects(operation(writer));
    await assert.rejects(writer.finish({ durationSeconds: 9 }));
    await writer.abort(); await writer.abort();
  }
  assert.deepEqual(store.list('owner'), []);
});

test('rejects truncated/trailing boxes, sequence corruption, wrong tracks and absolute media offsets', async t => {
  const { store } = await fixture(t);
  const mutations = [
    bytes => bytes.subarray(0, bytes.length - 1),
    bytes => Buffer.concat([bytes, Buffer.from([1])]),
    bytes => { const box = nestedBox(bytes, ['moof', 'mfhd']); bytes[box.start + 15] = 9; return bytes; },
    bytes => { const box = nestedBox(bytes, ['moof', 'traf', 'tfhd']); bytes[box.start + 15] = 99; return bytes; },
    bytes => { const box = nestedBox(bytes, ['moof', 'traf', 'tfhd']); bytes[box.start + 11] |= 1; return bytes; },
    bytes => { const box = nestedBox(bytes, ['moof', 'traf', 'trun']); bytes.fill(0xff, box.start + 16, box.start + 20); return bytes; },
  ];
  for (const mutate of mutations) {
    const writer = await store.begin({ ownerUserID: 'owner', title: 'Bad recording' });
    await writer.appendInit(encoded.init);
    await assert.rejects(writer.appendFragment({ index: 1, duration: 4, bytes: mutate(Buffer.from(encoded.segments[0])) }));
    await assert.rejects(writer.finish({ durationSeconds: 9 }));
    await writer.abort();
  }
  const writer = await store.begin({ ownerUserID: 'owner', title: 'Out of order' });
  await writer.appendInit(encoded.init);
  await assert.rejects(writer.appendFragment({ index: 2, duration: 4, bytes: encoded.segments[0] }));
  await writer.abort();
});

test('requires the pinned AVC/AAC decoder configuration and forward decode times', async t => {
  const { store } = await fixture(t);
  for (const [oldType, newType] of [['avc1', 'hvc1'], ['avcC', 'junk'], ['esds', 'junk'], ['mvex', 'junk']]) {
    const writer = await store.begin({ ownerUserID: 'owner', title: 'Invalid codec' });
    const init = Buffer.from(encoded.init);
    const offset = init.indexOf(Buffer.from(oldType));
    assert.ok(offset > 0); init.write(newType, offset, 'ascii');
    await assert.rejects(writer.appendInit(init)); await writer.abort();
  }
  const writer = await store.begin({ ownerUserID: 'owner', title: 'Backwards time' });
  await writer.appendInit(encoded.init);
  await writer.appendFragment({ index: 1, duration: 4, bytes: encoded.segments[0] });
  const fragment = Buffer.from(encoded.segments[1]);
  const tfdt = nestedBox(fragment, ['moof', 'traf', 'tfdt']);
  fragment.fill(0, tfdt.start + 12, tfdt.start + 20);
  await assert.rejects(writer.appendFragment({ index: 2, duration: 4, bytes: fragment }), /backwards/);
  await writer.abort();
});

test('abort retains only a private partial prefix and queued bytes have a fixed bound', async t => {
  const { root, store } = await fixture(t);
  const writer = await store.begin({ ownerUserID: 'owner', title: 'Cancelled' });
  await writer.appendInit(encoded.init);
  await writer.abort();
  await assert.rejects(writer.finish({ durationSeconds: 9 }), /aborted/);
  await assert.rejects(writer.appendFragment({ index: 1, duration: 4, bytes: encoded.segments[0] }), /closed/);
  const [ownerDirectory] = await readdir(root);
  const partial = path.join(root, ownerDirectory, `${writer.id}.mp4.partial`);
  assert.deepEqual(await readFile(partial), Buffer.from(encoded.init));
  assert.deepEqual(store.list('owner'), []);
  const slow = await store.begin({ ownerUserID: 'owner', title: 'Queue limit' });
  const packet = new Uint8Array(16 * 1024 * 1024);
  const results = await Promise.allSettled([slow.appendInit(packet), slow.appendInit(packet), slow.appendInit(packet)]);
  assert.ok(results.every(result => result.status === 'rejected' && /cannot keep up/.test(result.reason.message)));
  await slow.abort();
});

test('handles partial writes and never completes after a failed sync', async t => {
  let writes = 0, syncs = 0;
  const partialIO = { open: async (...args) => {
    const handle = await open(...args);
    if (!String(args[0]).endsWith('.partial')) return handle;
    return { write: async (bytes, offset, length, position) => { writes++; return handle.write(bytes, offset, Math.min(length, 23), position); },
      sync: async () => { syncs++; return handle.sync(); }, close: () => handle.close() };
  } };
  const good = await fixture(t, partialIO);
  const writer = await recorded(good.store);
  const result = await writer.finish({ durationSeconds: 9 });
  verifySeekableFile(await readFile(result.path));
  assert.ok(writes > encoded.segments.length + 1);
  assert.ok(syncs >= encoded.segments.length + 2);
  const bad = await fixture(t, { open: async (...args) => {
    const handle = await open(...args);
    if (!String(args[0]).endsWith('.partial')) return handle;
    return { write: (...values) => handle.write(...values), sync: async () => { throw Error('Disk sync failed'); }, close: () => handle.close() };
  } });
  const failed = await bad.store.begin({ ownerUserID: 'owner', title: 'Disk failure' });
  await assert.rejects(failed.appendInit(encoded.init), /sync/);
  await assert.rejects(failed.finish({ durationSeconds: 9 }));
  await failed.abort();
  assert.deepEqual(bad.store.list('owner'), []);
});

test('local playback resolves only an owned recording including older rows without meeting metadata', async t => {
  const { store } = await fixture(t);
  const writer = await recorded(store, 'owner');
  const recording = await writer.finish({ durationSeconds: 9 });
  assert.equal(store.getRecordingPath({ ownerUserID: 'owner', id: recording.id }), recording.path);
  assert.equal(store.getRecordingPath({ ownerUserID: 'other', id: recording.id }), null);
  assert.throws(() => store.getRecordingPath({ ownerUserID: 'owner', id: '../escape' }));
});

test('renderer metadata exposes bounded extractive summary only for its local recording owner', async t => {
  const { store } = await fixture(t);
  const writer = await recorded(store, 'owner', { ownerUserID: 'owner' });
  const recording = await writer.finish({ durationSeconds: 200 });
  const chapters=Array.from({length:10},(_,index)=>({start:index*21,title:`Chapter ${index}`}));
  await store.saveProcessing({ownerUserID:'owner',id:recording.id,processing:{phase:'completed',transcriptionMode:'local',localOnly:true,
    transcriptComplete:true,text:'Private full transcript never crosses the metadata projection.',summaryEngine:'extractive-local',
    suggestedTitle:'  A suggested local title  ',summary:`<img src=x onerror=alert(1)> ${'plain text '.repeat(100)}`,chapters}});
  const ownerView=store.list('owner')[0].processing;
  assert.equal(ownerView.localOnly,true);
  assert.equal(ownerView.localSummary.suggestedTitle,'A suggested local title');
  assert.equal(ownerView.localSummary.summary.length,700);
  assert.equal(ownerView.localSummary.chapters.length,8);
  assert.equal(ownerView.localSummary.chapters[0].start,0);
  assert.equal(Object.hasOwn(ownerView,'text'),false,'Raw transcript text is never included in the renderer metadata.');
  assert.deepEqual(store.list('other'),[],'Owner scoped listing does not expose another user’s local summary.');
  await store.saveProcessing({ownerUserID:'owner',id:recording.id,processing:{phase:'completed',transcriptionMode:'local',localOnly:true,
    transcriptComplete:true,text:'Private full transcript never crosses the metadata projection.',summaryEngine:'flan-t5-small-local',
    suggestedTitle:'Walkthrough',summary:'The walkthrough filters the inventory by warehouse and exports a restocking report.',chapters:[]}});
  assert.equal(store.list('owner')[0].processing.localSummary.source,'on-device-ai');
  await store.saveProcessing({ownerUserID:'owner',id:recording.id,processing:{phase:'completed',transcriptionMode:'local',localOnly:true,
    transcriptComplete:true,text:'Private full transcript never crosses the metadata projection.',summaryEngine:'t5-cnn-25k-local',
    suggestedTitle:'Walkthrough',summary:'The walkthrough filters the inventory by warehouse and exports a restocking report.',chapters:[]}});
  assert.equal(store.list('owner')[0].processing.localSummary.source,'on-device-ai');
  await assert.rejects(store.saveProcessing({ownerUserID:'other',id:recording.id,processing:{localOnly:true,summaryEngine:'extractive-local',summary:'private'}}),/Recording no longer exists/u);
});

test('settings and durable completion deduplication remain bound to each owner', async t => {
  const { root, store } = await fixture(t);
  assert.deepEqual(store.getSettings('owner'), { ownerUserID: 'owner', autoJoin: false, participantConsent: false,
    systemAudioConsent: false, meetingReminders: false, localTranscription: false, selection: { useAll: true, ids: [] } });
  const settings = { expectedOwnerUserID: 'owner', ownerUserID: 'owner', autoJoin: true, participantConsent: true,
    systemAudioConsent: true, automaticMicrophone: true, meetingReminders: true, localTranscription: true,
    selection: { useAll: false, ids: ['calendar-b', 'calendar-a', 'calendar-a'] } };
  await store.saveSettings(settings);
  await assert.rejects(store.saveSettings({ ...settings, expectedOwnerUserID: 'other' }));
  assert.deepEqual(store.getSettings('owner').selection.ids, ['calendar-b', 'calendar-a']);
  assert.equal(store.getSettings('owner').meetingReminders, true);
  assert.equal(store.getSettings('owner').localTranscription,true);
  assert.equal(store.getSettings('other').participantConsent, false);
  assert.equal(store.getSettings('other').automaticMicrophone, undefined);
  assert.equal(store.getSettings('other').localTranscription,false);
  const writer = await recorded(store);
  const recording = await writer.finish({ durationSeconds: 9 });
  const entry = { ownerUserID: 'owner', occurrenceKey: 'occurrence', recording };
  assert.equal(store.hasCompleted(entry), false);
  await Promise.all([store.markCompleted(entry), store.markCompleted(entry)]);
  assert.equal(store.hasCompleted(entry), true);
  assert.equal(store.hasCompleted({ ownerUserID: 'other', occurrenceKey: 'occurrence' }), false);
  await assert.rejects(store.markCompleted({ ...entry, ownerUserID: 'other' }));
  await assert.rejects(store.markCompleted({ ...entry, recording: { ...recording, path: '/arbitrary/file.mp4' } }));
  const restarted = createLocalRecordingStore({ root });
  assert.equal(restarted.hasCompleted(entry), true);
  assert.equal(restarted.getSettings('owner').autoJoin, true);
  assert.equal(restarted.getSettings('owner').automaticMicrophone, true);
});

test('continuation appends a separately saved take to the same note, preserves the gap and journals claims by owner',async t=>{
  const {root,store}=await fixture(t),meeting={attendees:['guest@example.com'],calendar:{calendar_id:'primary',event_id:'event-1'}};
  const attendeeCopy={status:'pending',calendar:meeting.calendar,retryAt:Date.parse('2026-11-06T12:30:00Z')};
  const firstWriter=await store.begin({ownerUserID:'owner',title:'Weekly meeting',createdAt:'2026-11-06T12:00:00Z',meeting,attendeeCopy});
  await firstWriter.appendAudio(new Uint8Array(8*16_000*2));
  await firstWriter.appendInit(encoded.init);
  for(let i=0;i<encoded.segments.length;i++) await firstWriter.appendFragment({index:i+1,duration:4,bytes:encoded.segments[i]});
  const first=await firstWriter.finish({durationSeconds:8});
  await store.saveProcessing({ownerUserID:'owner',id:first.id,processing:{...store.getProcessing({ownerUserID:'owner',id:first.id}),
    phase:'completed',transcriptComplete:true,nextFrame:1,transcribedFrames:1,text:'First take.',segments:[{start:0,end:1,text:'First take.'}],summary:'Original recap.',receipt:{url:'https://example.test'}}});
  const occurrenceKey='f'.repeat(64),entry={ownerUserID:'owner',occurrenceKey,recording:first};
  await store.markCompleted(entry);
  assert.equal(store.getCompletedRecordingForOccurrence({ownerUserID:'owner',occurrenceKey,calendarID:'primary',eventID:'event-1'}).id,first.id);
  const claim={ownerUserID:'owner',eventID:'a'.repeat(64),claimID:'11111111-1111-4111-8111-111111111111',recordingID:first.id};
  const receipt=await store.saveContinuationReceipt(claim);
  assert.deepEqual(store.listContinuationReceipts('owner'),[receipt]);
  assert.deepEqual(store.listContinuationReceipts('other'),[]);
  const resumed=await store.begin({ownerUserID:'owner',title:'ignored',createdAt:'2026-11-06T12:00:20Z',meeting,attendeeCopy,
    resumeRecordingID:first.id,resumeOccurrenceKey:occurrenceKey,resumeTakeID:'b'.repeat(32)});
  await resumed.appendInit(encoded.init);
  for(let i=0;i<encoded.segments.length;i++) await resumed.appendFragment({index:i+1,duration:4,bytes:encoded.segments[i]});
  await resumed.appendAudio(new Uint8Array(8*16_000*2).fill(5));
  const saved=await resumed.finish({durationSeconds:8});
  assert.equal(saved.id,first.id,'A resume stays in the original local note.');
  assert.equal(saved.playable,true);
  assert.equal(store.list('owner').length,1);
  assert.equal(store.hasCompleted(entry),true,'The durable meeting dedup remains bound to the original note.');
  const item=store.list('owner')[0];
  assert.equal(item.takes.length,2);
  assert.equal(item.takes[1].gapBeforeSeconds,12);
  assert.equal(item.timelineDurationSeconds,28);
  assert.equal(store.getTakePath({ownerUserID:'owner',id:first.id,takeID:'b'.repeat(32)}),saved.take.path);
  assert.deepEqual(item.attendeeCopies.map(copy=>[copy.takeNumber,copy.status,Object.hasOwn(copy,'calendar')]), [[1,'pending',false],[2,'pending',false]]);
  const copies=createLocalRecordingStore({root});
  assert.deepEqual(copies.listAttendeeCopies('owner').map(copy=>[copy.recordingID,copy.id]), [[first.id,first.id],[first.id,'b'.repeat(32)]]);
  assert.deepEqual(copies.listAttendeeCopies('other'), []);
  const info=store.getAudioInfo({ownerUserID:'owner',id:first.id});
  assert.equal(info.frameCount,448000);
  assert.deepEqual(info.takes.map(take=>take.startFrame),[0,320000]);
  assert.deepEqual(info.takes.map(take=>take.frameCount),[128000,128000]);
  const processing=store.getProcessing({ownerUserID:'owner',id:first.id});
  assert.equal(processing.phase,'pending');
  assert.equal(processing.transcriptComplete,false);
  assert.equal(processing.nextFrame,1);
  assert.equal(processing.summary,undefined);
  assert.equal(processing.receipt,undefined);
  assert.deepEqual(processing.segments,[{start:0,end:1,text:'First take.'}]);
  await store.removeContinuationReceipt({...claim});
  assert.deepEqual(createLocalRecordingStore({root}).listContinuationReceipts('owner'),[]);
  await store.deleteRecording({ownerUserID:'owner',expectedOwnerUserID:'owner',id:first.id,localOnlyConfirmed:true});
  assert.equal(store.getTakePath({ownerUserID:'owner',id:first.id,takeID:'b'.repeat(32)}),null,
    'Deleting the note removes every linked take file as well.');
});

test('meeting reminders default off when reading settings written by older desktop versions', async t => {
  const { root } = await fixture(t);
  const ownerUserID = 'owner', directory = path.join(root, createHash('sha256').update(ownerUserID).digest('hex'));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'library.json'), JSON.stringify({ version: 1, ownerUserID,
    settings: { ownerUserID, autoJoin: true, participantConsent: true, systemAudioConsent: true,
      selection: { useAll: true, ids: [] } }, recordings: [], completed: {} }));
  const store = createLocalRecordingStore({ root });
  assert.equal(store.getSettings(ownerUserID).meetingReminders, false);
  assert.equal(store.getSettings(ownerUserID).localTranscription, false);
});

test('a private recovery stays local across a restart even when the default is cloud processing',async t=>{
  const {root,store}=await fixture(t);
  const meeting={privateLocalOnly:true,attendees:[],calendar:{calendar_id:'primary',event_id:'event-1'}};
  const recording=await (await recorded(store,'owner',meeting)).finish({durationSeconds:9});
  const restored=createLocalRecordingStore({root});
  assert.equal(restored.list('owner')[0].processing.transcriptionMode,'local');
  assert.equal(restored.getProcessing({ownerUserID:'owner',id:recording.id}).meeting.privateLocalOnly,true);
  assert.equal(restored.list('owner')[0].attendeeCopies,undefined);
});

test('new meeting audio and processing checkpoints survive restart with owner isolation', async t => {
  const { root, store } = await fixture(t);
  const writer = await store.begin({ ownerUserID: 'owner', title: 'Meeting', createdAt: '2026-11-06T12:00:00Z',
    meeting: { attendees: ['owner@northwind.example'], calendar: { calendar_id: 'primary', event_id: 'event' } } });
  await writer.appendInit(encoded.init);
  for (let i = 0; i < encoded.segments.length; i++) await writer.appendFragment({ index: i + 1, duration: 4, bytes: encoded.segments[i] });
  await writer.appendAudio(new Uint8Array([1, 2, 3, 4]));
  const recording = await writer.finish({ durationSeconds: 8 });
  const restored = createLocalRecordingStore({ root });
  assert.equal(restored.getAudioInfo({ ownerUserID: 'owner', id: recording.id }).frameCount, 2);
  assert.deepEqual([...await readFile(restored.getAudioInfo({ ownerUserID: 'owner', id: recording.id }).path)], [1, 2, 3, 4]);
  assert.equal(restored.getProcessing({ ownerUserID: 'other', id: recording.id }), null);
  const processing = restored.getProcessing({ ownerUserID: 'owner', id: recording.id });
  assert.equal(processing.phase, 'pending');
  await restored.saveProcessing({ ownerUserID: 'owner', id: recording.id, processing: { ...processing, phase: 'failed', error: 'Try again' } });
  assert.equal(createLocalRecordingStore({ root }).listProcessing('owner')[0].processing.error, 'Try again');
  await rm(recording.path);
  assert.equal(restored.getProcessing({ ownerUserID: 'owner', id: recording.id }), null);
  await assert.rejects(restored.saveProcessing({ ownerUserID: 'owner', id: recording.id, processing }), /no longer exists/);
});

test('saved meeting sharing is persisted under its original local owner only', async t => {
  const { root, store } = await fixture(t);
  const writer = await store.begin({ ownerUserID:'owner', title:'Share me', createdAt:'2026-11-06T12:00:00Z', meeting:{attendees:[]} });
  await writer.appendInit(encoded.init);
  for (let i=0;i<encoded.segments.length;i++) await writer.appendFragment({index:i+1,duration:4,bytes:encoded.segments[i]});
  const saved=await writer.finish({durationSeconds:8});
  const nonce='ab'.repeat(16), shareID=await C.ownerShareID('owner',nonce);
  const passwordSalt='34'.repeat(16), accessKey=await C.deriveKey('birdhouse',passwordSalt);
  const access={key:accessKey,passwordSalt,expiresAt:'2026-11-13T12:00:00Z'};
  assert.equal(await store.getShareRecord({ownerUserID:'other',id:saved.id}),null);
  const bound=await store.bindShare({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,recordingNonce:nonce,shareID,access});
  assert.equal(bound.shareID,shareID); assert.equal(bound.upload,'pending');
  assert.deepEqual(bound.access,access);
  await assert.rejects(store.bindShare({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,
    recordingNonce:nonce,shareID,access:{...access,passwordSalt:null}}),/Invalid meeting share access settings/);
  await assert.rejects(store.bindShare({ownerUserID:'other',expectedOwnerUserID:'other',id:saved.id,recordingNonce:nonce,shareID}),/unavailable/);
  await assert.rejects(store.bindShare({ownerUserID:'owner',expectedOwnerUserID:'other',id:saved.id,recordingNonce:nonce,shareID}),/owner changed/);
  await store.saveShareState({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,shareID,upload:'uploaded'});
  assert.equal(store.list('owner')[0].shareStatus,'uploaded');
  assert.deepEqual(store.list('owner')[0].shareAccess,{passwordProtected:true,expiresAt:access.expiresAt,updatePending:false});
  const nextAccess={key:'56'.repeat(16),passwordSalt:'78'.repeat(16),expiresAt:null};
  await store.saveShareAccessUpdate({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,shareID,
    update:{from:access,to:nextAccess}});
  const pending=await store.getShareRecord({ownerUserID:'owner',id:saved.id});
  assert.deepEqual(pending.share.access,access,'The current access remains authoritative until the remote update completes.');
  assert.deepEqual(pending.share.accessUpdate,{from:access,to:nextAccess});
  assert.deepEqual(store.list('owner')[0].shareAccess,{passwordProtected:true,expiresAt:access.expiresAt,updatePending:true});
  assert.ok(!JSON.stringify(store.list('owner')[0]).includes(accessKey),'Renderer state must not expose the derived password key.');
  await store.saveShareAccessUpdate({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,shareID,update:null});
  assert.deepEqual((await store.getShareRecord({ownerUserID:'owner',id:saved.id})).share.access,nextAccess);
  assert.equal(store.list('owner')[0].shareAccess.updatePending,false);
  assert.equal(store.list('other').length,0);
  const libraryPath=path.join(root,createHash('sha256').update('owner').digest('hex'),'library.json');
  const persisted=await readFile(libraryPath,'utf8');
  assert.ok(!persisted.includes('birdhouse'),'The local recording store must not persist the plaintext password.');
  assert.ok(persisted.includes(nextAccess.key));
  const legacy=JSON.parse(await readFile(libraryPath,'utf8')); delete legacy.recordings[0].width; delete legacy.recordings[0].height;
  await writeFile(libraryPath,JSON.stringify(legacy));
  const restored=await createLocalRecordingStore({root}).getShareRecord({ownerUserID:'owner',id:saved.id});
  assert.equal(restored.share.recordingNonce,nonce); assert.deepEqual([restored.width,restored.height],[640,360]);
  assert.deepEqual(restored.share.access,nextAccess);
  await assert.rejects(store.saveShareState({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,shareID:'r2'+'0'.repeat(38),upload:'uploaded'}),/no longer bound/);
});

test('renames and deletes legacy local rows under owner scope without touching cloud data', async t => {
  const { root, store } = await fixture(t);
  const writer = await recorded(store, 'owner');
  const saved = await writer.finish({ durationSeconds: 9 });
  const libraryPath = path.join(root, createHash('sha256').update('owner').digest('hex'), 'library.json');
  const legacy = JSON.parse(await readFile(libraryPath, 'utf8'));
  delete legacy.recordings[0].width; delete legacy.recordings[0].height; delete legacy.recordings[0].processing;
  await writeFile(libraryPath, JSON.stringify(legacy));
  const restored = createLocalRecordingStore({ root });
  await assert.rejects(restored.rename({ ownerUserID:'other', expectedOwnerUserID:'owner', id:saved.id, title:'Renamed' }), /owner changed/);
  await assert.rejects(restored.rename({ ownerUserID:'owner', expectedOwnerUserID:'owner', id:'../library', title:'Renamed' }), /title|Invalid/i);
  const renamed = await restored.rename({ ownerUserID:'owner', expectedOwnerUserID:'owner', id:saved.id, title:'  Renamed title  ' });
  assert.equal(renamed.title, 'Renamed title');
  assert.equal(restored.list('owner')[0].title, 'Renamed title');
  await assert.rejects(restored.deleteRecording({ ownerUserID:'owner', expectedOwnerUserID:'owner', id:saved.id }), /confirm/i);
  await assert.rejects(restored.deleteRecording({ ownerUserID:'other', expectedOwnerUserID:'other', id:saved.id, localOnlyConfirmed:true }), /unavailable/);
  await restored.deleteRecording({ ownerUserID:'owner', expectedOwnerUserID:'owner', id:saved.id, localOnlyConfirmed:true });
  assert.deepEqual(restored.list('owner'), []);
  await assert.rejects(readFile(saved.path), { code:'ENOENT' });
  assert.equal(createLocalRecordingStore({ root }).list('owner').length, 0);
});

test('local deletion waits for an in-flight same-recording operation', async t => {
  const { store } = await fixture(t);
  const writer = await recorded(store, 'owner');
  const saved = await writer.finish({ durationSeconds: 9 });
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const processing = store.withRecordingLock({ ownerUserID:'owner', id:saved.id }, async () => { enter(); await blocked; });
  await started;
  let deleted = false;
  const removal = store.deleteRecording({ ownerUserID:'owner', expectedOwnerUserID:'owner', id:saved.id, localOnlyConfirmed:true })
    .then(value => { deleted=true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deleted, false);
  assert.equal(store.list('owner').length, 1);
  release(); await processing; await removal;
  assert.equal(store.list('owner').length, 0);
  await assert.rejects(store.saveProcessing({ ownerUserID:'owner', id:saved.id, processing:{ phase:'completed' } }), /no longer exists/);
});

test('an account switch while deletion waits leaves the original owner data intact', async t => {
  const { store } = await fixture(t);
  const writer=await recorded(store,'owner'); const saved=await writer.finish({durationSeconds:9});
  let enter, release, current=true;
  const started=new Promise(resolve=>{enter=resolve;}), blocked=new Promise(resolve=>{release=resolve;});
  const inFlight=store.withRecordingLock({ownerUserID:'owner',id:saved.id},async()=>{enter();await blocked;}); await started;
  const removal=store.deleteRecording({ownerUserID:'owner',expectedOwnerUserID:'owner',id:saved.id,localOnlyConfirmed:true,isCurrent:()=>current});
  current=false; release(); await inFlight;
  await assert.rejects(removal,/account changed/i);
  assert.equal(store.list('owner').length,1); assert.ok((await readFile(saved.path)).length>0);
});

test('failed metadata commit restores staged media and keeps the recording available', async t => {
  let failCommit = false;
  const io = { rename: async (from, to) => {
    if (failCommit && to.endsWith('library.json')) { failCommit=false; throw Error('disk failure'); }
    return fsRename(from, to);
  } };
  const { store } = await fixture(t, io);
  const writer = await recorded(store, 'owner');
  const saved = await writer.finish({ durationSeconds: 9 });
  failCommit = true;
  await assert.rejects(store.deleteRecording({ ownerUserID:'owner', expectedOwnerUserID:'owner', id:saved.id, localOnlyConfirmed:true }), /disk failure/);
  assert.equal(store.list('owner').length, 1);
  assert.ok((await readFile(saved.path)).length > 0);
});

test('discard removes both media partials without adding a library row', async t => {
  const { root, store } = await fixture(t);
  const writer = await recorded(store, 'owner', {manual:true});
  await writer.discard();
  const [directory] = await readdir(root);
  assert.deepEqual(await readdir(path.join(root, directory)), []);
  assert.deepEqual(store.list('owner'), []);
});
