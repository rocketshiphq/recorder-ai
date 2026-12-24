import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMeetingProcessor, pcmChunks, whisperSamples } from '../src/meeting-processing.mjs';

const id = '0123456789abcdef0123456789abcdef';
const ownerUserID = 'owner';
const initial = () => ({ phase: 'pending', title: 'Planning', createdAt: '2026-11-10T09:00:00Z',
  meeting: { attendees: ['owner@northwind.example', 'guest@example.com'], calendar: {
    calendar_id: 'primary', event_id: 'event-1', ical_uid: 'ical-1', occurrence_start: '2026-11-10T09:00:00Z' } } });
const receipt = () => ({ verified: true, page_id: 'page-1', url: 'https://www.notion.so/page-1',
  recipients: ['owner@northwind.example'], email_status: 'confirmed', route: 'private', suppressed_duplicate: false });
const response = (data, status = 200) => ({ ok: status < 300, status, json: async () => data });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

async function fixture(t, { frames = 16000, fetcher, mode='cloud', localTranscribe, silent=false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'reel-processing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const audioPath = path.join(root, 'audio.pcm'), samples = Buffer.alloc(frames * 2);
  if (!silent) for (let i = 0; i < frames; i++) samples.writeInt16LE((i % 1000) - 500, i * 2);
  await writeFile(audioPath, samples);
  let processing = initial(), profile = { userID: ownerUserID, email: 'owner@northwind.example' }, tokenProvider = async () => 'firebase-token', tokenCalls=0;
  const listeners = new Set(), calls = [], writes = [], recordingTails = new Map();
  async function withRecordingLock({ownerUserID,id}, operation) {
    const key=JSON.stringify([ownerUserID,id]), previous=recordingTails.get(key)??Promise.resolve();
    let release; const gate=new Promise(resolve=>{release=resolve;}); const tail=previous.catch(()=>{}).then(()=>gate); recordingTails.set(key,tail);
    try { await previous.catch(()=>{}); return await operation(); }
    finally { release(); if(recordingTails.get(key)===tail) recordingTails.delete(key); }
  }
  const auth = { getProfile: () => profile, getIdToken: () => {tokenCalls++;return tokenProvider();}, onStateChange: listener => { listeners.add(listener); return () => listeners.delete(listener); } };
  const store = {
    withRecordingLock,
    getProcessing: args => args.ownerUserID === ownerUserID && args.id === id ? structuredClone(processing) : null,
    listProcessing: owner => owner === ownerUserID && processing ? [{ id, processing: structuredClone(processing) }] : [],
    saveProcessing: async args => { assert.equal(args.ownerUserID, ownerUserID); assert.equal(args.id, id); if (!processing) throw Error('Recording deleted');
      processing = structuredClone(args.processing); writes.push(structuredClone(processing)); },
    getAudioInfo: args => { assert.equal(args.ownerUserID, ownerUserID); return { path: audioPath, sampleRate: 16000, channels: 1, frameCount: frames }; }
  };
  const defaultFetch = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.headers.Authorization, 'Bearer firebase-token');
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/transcription')) return response({ text: 'Full transcript.', languages: [{ code: 'en' }], engine: 'OpenAI gpt-transcribe' });
    if (url.endsWith('/summary')) return response({ summary: 'Notes and explicit follow-ups.\n\nAction items\n- Owner: Send proposal', action_items: [{ task: 'Send proposal', owner: 'Owner', due: '' }], engine: 'OpenAI gpt-6.1-sol' });
    return response(receipt());
  };
  const processor = createMeetingProcessor({ allowedEmailDomain: 'northwind.example', speechURL:'https://speech.northwind.example', deliveryURL:'https://delivery.northwind.example', auth, store, fetch: fetcher ? (url, options) => { calls.push({ url, options }); return fetcher(url, options); } : defaultFetch,
    modeForOwner:()=>mode, localTranscribe });
  t.after(() => processor.dispose());
  return { processor, auth, store, calls, writes, samples,
    tokenCount:()=>tokenCalls,
    get: () => structuredClone(processing), set: value => { processing = structuredClone(value); },
    changeOwner: owner => { profile = owner ? { userID: owner } : null; for (const listener of listeners) listener(); },
    token: provider => { tokenProvider = provider; }, remove: () => { processor.cancel({ ownerUserID, id }); processing = null; },
    info: { path: audioPath, sampleRate: 16000, channels: 1, frameCount: frames } };
}

test('streams each PCM16 frame once across quiet boundaries with a bounded final chunk', async t => {
  const f = await fixture(t, { frames: 361 * 16000 + 17 });
  const pieces = [], frames = [];
  for await (const chunk of pcmChunks(f.info)) {
    const bytes = Buffer.from(await chunk.audio.arrayBuffer());
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF'); assert.equal(bytes.readUInt32LE(24), 16000);
    assert.ok(bytes.length <= 180 * 16000 * 2 + 44);
    pieces.push(bytes.subarray(44)); frames.push([chunk.startFrame, chunk.endFrame]);
  }
  assert.deepEqual(Buffer.concat(pieces), f.samples);
  assert.equal(frames[0][0], 0); assert.equal(frames.at(-1)[1], f.info.frameCount);
  for (let i = 1; i < frames.length; i++) assert.equal(frames[i - 1][1], frames[i][0]);
  assert.ok(frames.at(-1)[1] - frames.at(-1)[0] >= 16000);
});

test('linked takes retain absolute offsets while the unrecorded gap stays virtual silence',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'reel-processing-takes-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const firstPath=path.join(root,'first.pcm'),secondPath=path.join(root,'second.pcm');
  await writeFile(firstPath,Buffer.alloc(16_000*2,1));
  await writeFile(secondPath,Buffer.alloc(16_000*2,2));
  const info={sampleRate:16_000,channels:1,frameCount:64_000,takes:[
    {path:firstPath,startFrame:0,frameCount:16_000},
    {path:secondPath,startFrame:48_000,frameCount:16_000}
  ]};
  const chunks=[];
  for await(const chunk of pcmChunks(info)) chunks.push(chunk);
  assert.deepEqual(chunks.map(chunk=>[chunk.startFrame,chunk.endFrame]),[[0,16_000],[48_000,64_000]]);
  const resume=[];
  for await(const chunk of pcmChunks(info,{startFrame:16_000})) resume.push(chunk);
  assert.deepEqual(resume.map(chunk=>[chunk.startFrame,chunk.endFrame]),[[48_000,64_000]]);
  assert.equal(info.frameCount,64_000,'the gap affects segment timestamps but does not allocate PCM silence.');
});

test('persists transcript, summary, verified receipt and authoritative calendar identity in order', async t => {
  const f = await fixture(t);
  const first = f.processor.process({ ownerUserID, id });
  assert.equal(f.processor.process({ ownerUserID, id }), first);
  const result = await first;
  assert.equal(result.phase, 'completed'); assert.deepEqual(result.receipt, receipt());
  assert.equal(result.timingGranularity, 'chunk'); assert.equal(result.transcriptComplete, true);
  assert.equal(f.calls.length, 3);
  const delivered = JSON.parse(f.calls[2].options.body);
  assert.equal(delivered.id, '01234567-89ab-cdef-0123-456789abcdef');
  assert.deepEqual(delivered.calendar, initial().meeting.calendar);
  assert.equal(delivered.summary, 'Notes and explicit follow-ups.\n\nAction items\n- Owner: Send proposal');
  assert.equal(delivered.summary.match(/Send proposal/g).length, 1);
  assert.equal(delivered.segments[0].text, 'Full transcript.');
  assert.ok(f.writes.findIndex(p => p.transcriptComplete) < f.writes.findIndex(p => p.summary));
  await f.processor.process({ ownerUserID, id }); assert.equal(f.calls.length, 3);
});

test('manual cloud transcription requires a choice and makes summary notes on device', async t => {
  const f=await fixture(t);
  f.set({phase:'pending',title:'Saved window',createdAt:'2026-11-10T09:00:00Z',meeting:{manual:true}});
  assert.deepEqual(await f.processor.resume(),[]);
  assert.equal(f.calls.length,0,'Pending manual captures without a mode are never processed automatically.');
  assert.throws(()=>f.processor.process({ownerUserID,id}),/Choose a transcription mode/);
  assert.equal(f.calls.length,0);
  const result=await f.processor.process({ownerUserID,id,transcriptionMode:'cloud'});
  assert.equal(result.phase,'completed');
  assert.equal(result.transcriptOnly,false);
  assert.equal(result.text,'Full transcript.');
  assert.equal(result.summary,'Full transcript.');
  assert.equal(result.receipt,undefined);
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].url,/\/transcription$/);
  assert.equal(f.tokenCount(),1);
});

test('local mode transcribes locally, saves timestamps, and makes no service requests or cloud fallback', async t=>{
  let observed;
  const f=await fixture(t,{mode:'local',fetcher:async()=>{throw Error('Cloud request is forbidden in local mode.');},
    localTranscribe:async input=>{observed=input;return{text:'Quarterly revenue dashboard. The dashboard shows revenue by channel. First, review churn numbers. Finally, the revenue forecast looks strong.',chunks:[
      {timestamp:[0,.25],text:'Quarterly revenue dashboard.'},{timestamp:[.25,.5],text:'The dashboard shows revenue by channel.'},
      {timestamp:[.5,.75],text:'First, review churn numbers.'},{timestamp:[.75,1],text:'Finally, the revenue forecast looks strong.'}],language:'en',engine:'Whisper large-v3-turbo q8'};}});
  const result=await f.processor.process({ownerUserID,id});
  assert.equal(result.phase,'completed');assert.equal(result.localOnly,true);assert.equal(result.transcriptionMode,'local');
  assert.equal(result.engine,'Whisper large-v3-turbo q8');assert.equal(result.timingGranularity,'segment');
  assert.equal(result.summaryEngine,'extractive-local');assert.equal(result.receipt,undefined);
  assert.match(result.summary,/revenue/i);assert.match(result.suggestedTitle,/revenue/i);assert.deepEqual(result.chapters,[]);
  assert.equal(result.title,'Planning','The generated title remains a suggestion and never replaces the calendar meeting title.');
  assert.match(result.text,/Quarterly revenue dashboard/);assert.equal(result.segments[0].start,0);assert.equal(result.segments[1].start,.25);assert.equal(result.language,'en');
  assert.equal(f.calls.length,0);assert.ok(observed.samples instanceof Float32Array);assert.equal(observed.samples.length,16000);
  assert.equal(f.tokenCount(),0);
  assert.equal(observed.ownerUserID,ownerUserID);assert.equal(observed.id,id);assert.equal(observed.language,'en');
  let wavChunk;for await(const chunk of pcmChunks(f.info)){wavChunk=chunk;break;}
  const decoded=await whisperSamples(wavChunk.audio);
  assert.equal(decoded.length,16000);assert.ok(Math.abs(decoded[1]-f.samples.readInt16LE(2)/32768)<1e-7);
});

test('a private recovery overrides the cloud default and never sends a calendar recap',async t=>{
  const f=await fixture(t,{mode:'cloud',localTranscribe:async()=>({
    text:'Private local audio.',chunks:[],language:'en',engine:'Whisper large-v3-turbo q8'})});
  const processing=initial();
  processing.meeting.privateLocalOnly=true;
  f.set(processing);
  const result=await f.processor.process({ownerUserID,id});
  assert.equal(result.localOnly,true);
  assert.equal(result.receipt,undefined);
  assert.equal(f.calls.length,0);
  assert.equal(f.tokenCount(),0);
});

test('local manual transcription needs the signed-in owner but no recap recipient email',async t=>{
  const f=await fixture(t,{mode:'local',fetcher:async()=>{throw Error('Cloud must not be called.');},
    localTranscribe:async()=>({text:'A saved window walkthrough transcript with a few concrete steps.',chunks:[],language:'en',engine:'Whisper large-v3-turbo q8'})});
  f.set({phase:'pending',title:'Saved window',createdAt:'2026-11-10T09:00:00Z',meeting:{manual:true}});
  f.changeOwner(ownerUserID); // same signed-in owner, with no email claim
  const result=await f.processor.process({ownerUserID,id,transcriptionMode:'local'});
  assert.equal(result.phase,'completed');assert.equal(result.localOnly,true);assert.equal(result.transcriptOnly,false);
  assert.equal(result.receipt,undefined);assert.equal(f.calls.length,0);
});

test('a saved local window recording resumes automatically and summarizes very short speech',async t=>{
  const f=await fixture(t,{localTranscribe:async({background})=>{
    assert.equal(background,true,'Automatic transcription should not focus the inference window.');
    return {text:'Check, check, check.',chunks:[],language:'en',engine:'Whisper large-v3-turbo q8'};
  }});
  f.set({phase:'pending',title:'My edited title',createdAt:'2026-11-10T09:00:00Z',meeting:{manual:true},transcriptionMode:'local'});
  const [{value:result}]=await f.processor.resume();
  assert.equal(result.phase,'completed');
  assert.equal(result.text,'Check, check, check.');
  assert.equal(result.summary,'The speaker repeated “Check” 3 times.');
  assert.equal(result.suggestedTitle,'Repeated “Check”');
  assert.equal(result.title,'My edited title');
  assert.ok(f.writes.some(processing=>processing.phase==='transcribing'));
  assert.equal(f.calls.length,0);
  assert.equal(f.tokenCount(),0);
});

test('silent saved audio finishes without invoking a transcription model or inventing notes',async t=>{
  let localCalls=0;
  const f=await fixture(t,{silent:true,localTranscribe:async()=>{
    localCalls++;
    return {text:'An invented sentence.',chunks:[],language:'en',engine:'Whisper large-v3-turbo q8'};
  }});
  f.set({phase:'pending',title:'Silent window',createdAt:'2026-11-10T09:00:00Z',meeting:{manual:true},transcriptionMode:'local'});
  const result=await f.processor.process({ownerUserID,id});
  assert.equal(result.phase,'completed');
  assert.equal(result.noSpeech,true);
  assert.deepEqual(result.segments,[]);
  assert.equal(result.summary,null);
  assert.equal(result.suggestedTitle,null);
  assert.equal(localCalls,0);
  assert.equal(f.calls.length,0);
});

test('manual cloud transcription checks the team account before sending audio',async t=>{
  const f=await fixture(t);
  f.set({phase:'pending',title:'Saved window',createdAt:'2026-11-10T09:00:00Z',meeting:{manual:true}});
  f.changeOwner(ownerUserID); // matching signed-in owner, but no eligible team email
  await assert.rejects(f.processor.process({ownerUserID,id,transcriptionMode:'cloud'}),/team account to process/u);
  assert.equal(f.calls.length,0,'Unauthorized manual cloud transcription must not upload audio.');
});

test('empty local transcription completes without inventing a title or summary',async t=>{
  const f=await fixture(t,{mode:'local',fetcher:async()=>{throw Error('Cloud request is forbidden in local mode.');},
    localTranscribe:async()=>({text:'',chunks:[],language:'en',engine:'Whisper large-v3-turbo q8'})});
  const result=await f.processor.process({ownerUserID,id});
  assert.equal(result.phase,'completed');assert.equal(result.noSpeech,true);assert.equal(result.localOnly,true);
  assert.equal(result.summary,null);assert.equal(result.suggestedTitle,null);assert.equal(result.summaryEngine,null);
  assert.deepEqual(result.chapters,[]);assert.equal(result.receipt,undefined);assert.equal(f.calls.length,0);assert.equal(f.tokenCount(),0);
});

test('local Whisper silence markers never become transcript text or notes', async t => {
  const marker = '[BLANK_AUDIO]';
  const f = await fixture(t, { mode: 'local', localTranscribe: async () => ({
    text: marker, chunks: [{ timestamp: [0, 1], text: marker }], engine: 'Whisper large-v3-turbo q8'
  }) });
  const result = await f.processor.process({ ownerUserID, id });
  assert.equal(result.phase, 'completed');
  assert.equal(result.noSpeech, true);
  assert.equal(result.text, '');
  assert.deepEqual(result.segments, []);
  assert.equal(result.summary, null);
  assert.equal(result.suggestedTitle, null);
  assert.ok(f.writes.every(write => !write.text?.includes(marker)));
});

test('local Whisper keeps speech timing while removing markers from new and saved segments', async t => {
  const f = await fixture(t, { mode: 'local', frames: 32_000, localTranscribe: async ({ samples }) => {
    assert.equal(samples.length, 16_000);
    return {
      text: '[BLANK_AUDIO] Review the test plan.', engine: 'Whisper large-v3-turbo q8',
      chunks: [{ timestamp: [0, 0.25], text: '[BLANK_AUDIO]' },
        { timestamp: [0.25, 0.75], text: 'Review [blank_audio] the test plan.' }]
    };
  } });
  f.set({ ...f.get(), phase: 'transcribing', transcriptionMode: 'local', nextFrame: 16_000,
    transcribedFrames: 16_000, text: '[BLANK_AUDIO] Schedule a follow-up.',
    segments: [{ start: 0, end: 0.25, text: '[BLANK_AUDIO]' },
      { start: 0.25, end: 1, text: 'Schedule a follow-up.' }] });

  const [{ value: result }] = await f.processor.resume();
  assert.equal(result.noSpeech, false);
  assert.equal(result.text, 'Schedule a follow-up. Review the test plan.');
  assert.deepEqual(result.segments, [{ start: 0.25, end: 1, text: 'Schedule a follow-up.' },
    { start: 1.25, end: 1.75, text: 'Review the test plan.' }]);
  assert.doesNotMatch(result.summary, /blank_audio/i);
});

test('local retry cleans a saved transcript even when all audio has already been processed', async t => {
  const f = await fixture(t, { mode: 'local', localTranscribe: async () => {
    assert.fail('Completed transcription must not invoke Whisper again');
  } });
  f.set({ ...f.get(), phase: 'failed', transcriptionMode: 'local', transcriptComplete: true,
    text: '[BLANK_AUDIO]', segments: [{ start: 0, end: 1, text: '[BLANK_AUDIO]' }] });

  const result = await f.processor.process({ ownerUserID, id });
  assert.equal(result.phase, 'completed');
  assert.equal(result.noSpeech, true);
  assert.equal(result.text, '');
  assert.deepEqual(result.segments, []);
  assert.equal(result.suggestedTitle, null);
});

test('local model failure is recorded locally and never falls back to cloud',async t=>{
  const f=await fixture(t,{mode:'local',fetcher:async()=>{throw Error('Cloud must not be called.');},localTranscribe:async()=>{throw Error('Local model is unavailable offline.');}});
  await assert.rejects(f.processor.process({ownerUserID,id}),/unavailable offline/);
  assert.equal(f.get().phase,'failed');assert.equal(f.get().failedPhase,'transcribing');assert.equal(f.calls.length,0);
});

test('switching accounts during local inference cancels it before transcript persistence',async t=>{
  let entered;const started=new Promise(resolve=>{entered=resolve;});
  const f=await fixture(t,{mode:'local',localTranscribe:({signal})=>new Promise((resolve,reject)=>{
    entered();signal.addEventListener('abort',()=>reject(Object.assign(Error('Local job cancelled.'),{name:'AbortError'})),{once:true});
  })});
  const operation=f.processor.process({ownerUserID,id});await started;
  const writes=f.writes.length;f.changeOwner('other');
  assert.equal(await operation,null);assert.equal(f.writes.length,writes);assert.equal(f.calls.length,0);
  assert.equal(f.get().text,undefined);
});

test('record deletion waits for in-flight processing and cannot be resurrected by a later checkpoint', async t => {
  let enter, release;
  const started=new Promise(resolve=>{enter=resolve;}), blocked=new Promise(resolve=>{release=resolve;});
  let first=true;
  const f=await fixture(t,{fetcher:async(url,options)=>{
    if(url.endsWith('/transcription')&&first){first=false;enter();await blocked;return response({text:'Transcript.',languages:[{code:'en'}],engine:'OpenAI gpt-transcribe'});}
    if(url.endsWith('/summary')) return response({summary:'Summary',engine:'OpenAI gpt-6.1-sol'});
    return response(receipt());
  }});
  const processing=f.processor.process({ownerUserID,id}); await started;
  let deleted=false;
  const removal=f.store.withRecordingLock({ownerUserID,id},async()=>{f.set(null);deleted=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(deleted,false); assert.ok(f.get());
  release(); await processing; await removal;
  assert.equal(deleted,true); assert.equal(f.get(),null);
  assert.equal(f.writes.at(-1).phase,'completed');
});

test('summary failure preserves completed transcript and retry sends no audio again', async t => {
  let fail = true;
  const f = await fixture(t, { fetcher: async url => url.endsWith('/transcription')
    ? response({ text: 'Saved transcript', engine: 'OpenAI gpt-transcribe' })
    : url.endsWith('/summary') ? fail ? response({}, 503) : response({ summary: 'Saved notes', engine: 'OpenAI gpt-6.1-sol' }) : response(receipt()) });
  await assert.rejects(f.processor.process({ ownerUserID, id }), /503/);
  assert.equal(f.get().text, 'Saved transcript'); assert.equal(f.get().transcriptComplete, true);
  assert.equal(f.get().failedPhase, 'summarizing'); assert.equal(f.get().phase, 'failed');
  fail = false;
  await f.processor.resume();
  assert.equal(f.get().phase, 'failed'); // Automatic resume does not loop a known failure.
  await f.processor.process({ ownerUserID, id });
  assert.equal(f.get().phase, 'completed');
  assert.equal(f.calls.filter(call => call.url.endsWith('/transcription')).length, 1);
});

test('delivery uncertainty retries identical identity and content without repeating notes', async t => {
  let first = true;
  const payloads = [];
  const f = await fixture(t, { fetcher: async (url, options) => {
    if (url.endsWith('/transcription')) return response({ text: 'Transcript', engine: 'OpenAI gpt-transcribe' });
    if (url.endsWith('/summary')) return response({ summary: 'Notes', engine: 'OpenAI gpt-6.1-sol' });
    payloads.push(options.body);
    if (first) { first = false; throw Error('Lost receipt'); }
    return response({ ...receipt(), suppressed_duplicate: true });
  } });
  await assert.rejects(f.processor.process({ ownerUserID, id }), /Lost receipt/);
  assert.equal(f.get().summary, 'Notes'); assert.equal(f.get().failedPhase, 'delivering');
  await f.processor.process({ ownerUserID, id });
  assert.equal(f.get().receipt.suppressed_duplicate, true); assert.equal(payloads[0], payloads[1]);
  assert.equal(f.calls.length, 4);
});

test('a changed owner during token refresh cannot send or persist new processing results', async t => {
  const f = await fixture(t), token = deferred(), waiting = deferred();
  f.token(() => { waiting.resolve(); return token.promise; });
  const operation = f.processor.process({ ownerUserID, id });
  await waiting.promise;
  const before = f.writes.length;
  f.changeOwner('other'); token.resolve('stale-owner-token');
  assert.equal(await operation, null);
  assert.equal(f.calls.length, 0); assert.equal(f.writes.length, before);
  await f.processor.resume(); assert.equal(f.calls.length, 0);
});

test('deletion while a service response is pending cannot resurrect a job or send summary/delivery', async t => {
  const reply = deferred(), started = deferred();
  const f = await fixture(t, { fetcher: async () => { started.resolve(); return reply.promise; } });
  const operation = f.processor.process({ ownerUserID, id });
  await started.promise; f.remove();
  reply.resolve(response({ text: 'Late transcript', engine: 'OpenAI gpt-transcribe' }));
  assert.equal(await operation, null); assert.equal(f.get(), null); assert.equal(f.calls.length, 1);
  await f.processor.resume(); assert.equal(f.calls.length, 1);
});

test('restart resumes only explicitly registered owner jobs and preserves completed transcription', async t => {
  const f = await fixture(t);
  f.set({ ...initial(), phase: 'summarizing', transcriptComplete: true, nextFrame: 16000,
    text: 'Durable transcript', segments: [{ start: 0, end: 1, text: 'Durable transcript' }] });
  f.processor.dispose();
  const restarted = createMeetingProcessor({ allowedEmailDomain: 'northwind.example', speechURL:'https://speech.northwind.example', deliveryURL:'https://delivery.northwind.example', auth: f.auth, store: f.store, fetch: async url => url.endsWith('/summary')
    ? response({ summary: 'Notes after restart', engine: 'OpenAI gpt-6.1-sol' }) : response(receipt()) });
  t.after(() => restarted.dispose());
  await restarted.resume();
  assert.equal(f.get().phase, 'completed'); assert.equal(f.get().summary, 'Notes after restart');
  assert.equal(f.get().text, 'Durable transcript');
});

test('unverified delivery remains visible and retryable, and no-speech recordings do not deliver', async t => {
  const f = await fixture(t, { fetcher: async url => url.endsWith('/transcription')
    ? response({ text: 'Transcript', engine: 'OpenAI gpt-transcribe' }) : url.endsWith('/summary')
      ? response({ summary: 'Notes', engine: 'OpenAI gpt-6.1-sol' }) : response({ ...receipt(), email_status: 'pending' }) });
  await assert.rejects(f.processor.process({ ownerUserID, id }), /not confirmed/);
  assert.equal(f.get().phase, 'failed'); assert.equal(f.get().summary, 'Notes'); assert.equal(f.get().receipt, undefined);
  const silent = await fixture(t, { fetcher: async () => response({ text: '', engine: 'OpenAI gpt-transcribe' }) });
  await silent.processor.process({ ownerUserID, id });
  assert.equal(silent.get().noSpeech, true); assert.equal(silent.calls.length, 1);
});

test('interrupted transcription resumes at the durable next frame without resending its saved prefix', async t => {
  let transcription = 0;
  const chunks = [];
  const f = await fixture(t, { frames: 181 * 16000, fetcher: async (url, options) => {
    if (url.endsWith('/transcription')) {
      chunks.push(Buffer.from(await options.body.get('audio').arrayBuffer()).subarray(44));
      transcription++;
      if (transcription === 2) return response({}, 503);
      return response({ text: transcription === 1 ? 'First saved chunk' : 'Remaining audio', engine: 'OpenAI gpt-transcribe' });
    }
    return url.endsWith('/summary') ? response({ summary: 'Complete notes', engine: 'OpenAI gpt-6.1-sol' }) : response(receipt());
  } });
  await assert.rejects(f.processor.process({ ownerUserID, id }), /503/);
  const next = f.get().nextFrame;
  assert.ok(next > 0 && next < f.info.frameCount);
  assert.equal(f.get().segments.length, 1);
  await f.processor.process({ ownerUserID, id });
  assert.deepEqual(chunks[1], chunks[2]);
  assert.deepEqual(Buffer.concat([chunks[0], chunks[2]]), f.samples);
  assert.equal(f.get().text, 'First saved chunk Remaining audio');
});

test('returning owner queues a fresh run while its cancelled request is still settling', async t => {
  const started = deferred(), staleReply = deferred();
  let calls = 0;
  const f = await fixture(t, { fetcher: async url => {
    calls++;
    if (calls === 1) { started.resolve(); return staleReply.promise; }
    if (url.endsWith('/transcription')) return response({ text: 'Fresh owner transcript', engine: 'OpenAI gpt-transcribe' });
    if (url.endsWith('/summary')) return response({ summary: 'Fresh notes', engine: 'OpenAI gpt-6.1-sol' });
    return response(receipt());
  } });
  const cancelledRun = f.processor.process({ ownerUserID, id });
  await started.promise;
  f.changeOwner('other'); f.changeOwner(ownerUserID);
  const resumedRun = f.processor.process({ ownerUserID, id });
  assert.notEqual(resumedRun, cancelledRun);
  staleReply.resolve(response({ text: 'Stale transcript', engine: 'OpenAI gpt-transcribe' }));
  assert.equal(await cancelledRun, null);
  await resumedRun;
  assert.equal(f.get().phase, 'completed'); assert.equal(f.get().text, 'Fresh owner transcript');
  assert.equal(calls, 4);
});

test('long meeting PCM metadata is accepted without a three-hour limit', async t => {
  const f = await fixture(t);
  // Metadata passes duration validation; the intentionally short fixture then
  // fails the exact file-size check before any allocation or network request.
  await assert.rejects(async () => {
    for await (const chunk of pcmChunks({ ...f.info, frameCount: 4 * 60 * 60 * 16000 })) void chunk;
  }, /audio is incomplete/);
});

test('a pasted-link recording reconciles delivery only to the signed-in owner', async t => {
  let deliverToExtraRecipient = true;
  const f = await fixture(t, { fetcher: async (url, options) => {
    if (url.endsWith('/transcription')) return response({ text: 'A transcript', engine: 'OpenAI gpt-transcribe' });
    if (url.endsWith('/summary')) return response({ summary: 'A summary', engine: 'OpenAI gpt-6.1-sol' });
    const body = JSON.parse(options.body);
    assert.equal(body.calendar, null);
    assert.deepEqual(body.attendees, []);
    return response({ ...receipt(), recipients: deliverToExtraRecipient
      ? ['owner@northwind.example', 'other@northwind.example'] : ['owner@northwind.example'] });
  } });
  f.set({ ...initial(), meeting: { calendar: null, attendees: ['ignored@northwind.example'] } });
  await assert.rejects(f.processor.process({ ownerUserID, id }), /delivery was not confirmed/);
  assert.equal(f.get().phase, 'failed');
  deliverToExtraRecipient = false;
  const result = await f.processor.process({ ownerUserID, id });
  assert.equal(result.phase, 'completed');
  assert.deepEqual(result.receipt.recipients, ['owner@northwind.example']);
});
