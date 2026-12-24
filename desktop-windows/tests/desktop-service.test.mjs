import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createCompanionStartup, createDesktopService, desktopBrowserAppArguments, desktopLaunchAction, desktopLocalCaptureRequest, desktopProductURL } from '../src/desktop-service.mjs';
import { createMeetingCoordinator, meetingOccurrenceKey } from '../src/meeting-coordinator.mjs';

const org = {meetingServiceURL:'https://meetings.northwind.example', viewerBase:'https://library.northwind.example', viewerPath:'reel', notesBaseURL:'https://library.northwind.example/reel', webBase:'https://record.northwind.example'};
const initial = ownerUserID => ({ ownerUserID, autoJoin: false, participantConsent: false,
  systemAudioConsent: false, meetingReminders: false, localTranscription: false, selection: { useAll: true, ids: [] } });
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const settle = () => new Promise(resolve => setImmediate(resolve));

test('portable startup reads and changes only this organization’s per-user login item', () => {
  const executable = 'C:\\User Apps\\Reel.exe';
  const name = 'Reel Companion organization-a';
  let own = null;
  const otherItems = [
    { name, scope:'machine', enabled:true },
    { name:'Reel Companion organization-b', scope:'user', enabled:true },
  ];
  const app = {
    isPackaged:true,
    getLoginItemSettings(options) {
      assert.deepEqual(options,{ path:executable,args:[] });
      return { launchItems:[...otherItems,...(own ? [own] : [])] };
    },
    setLoginItemSettings(options) {
      assert.deepEqual(options,{ path:executable,args:[],name,openAtLogin:options.enabled,enabled:options.enabled });
      own=options.openAtLogin ? { name,scope:'user',enabled:options.enabled } : null;
    },
  };
  const startup=createCompanionStartup({app,executable,organizationKey:'organization-a'});
  assert.deepEqual(startup.state(),{mode:'portable',enabled:false});
  startup.setEnabled(true);
  assert.equal(startup.state().enabled,true);
  own.enabled=false; // Windows Startup Apps was used to turn it off.
  assert.equal(startup.state().enabled,false);
  assert.equal(own.enabled,false);
  startup.setEnabled(false);
  assert.equal(own,null);
});

test('MSIX startup sends the user to Windows Settings without changing registry login items', async () => {
  const urls=[];
  const startup=createCompanionStartup({windowsStore:true,shell:{openExternal:async url=>urls.push(url)}});
  const service=createDesktopService({startup});
  assert.deepEqual(service.state().startup,{mode:'windows-settings'});
  await service.action('openStartupSettings');
  assert.deepEqual(urls,['ms-settings:startupapps']);
  await assert.rejects(service.action('setCompanionStartup',{enabled:true}));
});

test('MSIX product launch arguments select the configured Recorder and Notetaker routes', () => {
  assert.equal(desktopLaunchAction(['Reel.exe', '--open-recorder']), 'openRecorder');
  assert.equal(desktopLaunchAction(['Reel.exe', '--open-notetaker']), 'openNotetaker');
  assert.equal(desktopLaunchAction(['Reel.exe']), null);
  assert.equal(desktopLaunchAction(['Reel.exe', '--open-recorder', '--open-notetaker']), null);
  assert.equal(desktopLaunchAction(['Reel.exe', '--open-recorder', '--open-recorder']), 'openRecorder');
  assert.equal(desktopProductURL('openRecorder', org), 'https://record.northwind.example/record');
  assert.equal(desktopProductURL('openNotetaker', org), 'https://record.northwind.example/notetaker');
  assert.deepEqual(desktopBrowserAppArguments('openRecorder', org), ['--app=https://record.northwind.example/record']);
  assert.deepEqual(desktopBrowserAppArguments('openNotetaker', org), ['--app=https://record.northwind.example/notetaker']);
  assert.throws(() => desktopProductURL('openLibrary', org), /Unknown product launch/);
  assert.throws(() => desktopProductURL('openRecorder', null), /organization has not configured/);
});

test('local fallback protocol opens only the explicit window capture route', () => {
  assert.deepEqual(desktopLocalCaptureRequest(['Reel.exe','reel-notetaker://record-open-call']),{eventID:null,mode:'record'});
  assert.deepEqual(desktopLocalCaptureRequest(['Reel.exe','reel-notetaker://record-open-call/']),{eventID:null,mode:'record'});
  assert.deepEqual(desktopLocalCaptureRequest(['Reel.exe',`reel-notetaker://record-open-call?id=${'a'.repeat(64)}`]),{eventID:'a'.repeat(64),mode:'record'});
  assert.deepEqual(desktopLocalCaptureRequest(['Reel.exe',`reel-notetaker://resume-meeting?id=${'b'.repeat(64)}`]),{eventID:'b'.repeat(64),mode:'resume'});
  for(const value of ['reel-notetaker://join-meeting?id=event','reel-notetaker://record-open-call?url=https://meet.google.com/abc-defg-hij',
    'reel-notetaker://record-open-call?id=bad','reel-notetaker://record-open-call?id=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&other=1',
    'reel-notetaker://resume-meeting','reel-notetaker://resume-meeting?id=bad',
    'https://record-open-call','reel-notetaker://record-open-call.evil','reel-notetaker://user@record-open-call'])
    assert.equal(desktopLocalCaptureRequest(['Reel.exe',value]),false,value);
  assert.equal(desktopLocalCaptureRequest(['Reel.exe','reel-notetaker://record-open-call','reel-notetaker://record-open-call']),false);
});

function fixture({ realCoordinator = false, discover, discoverOutlook, shareMeeting, reminderScheduler, attended, exportTrimmedCopy, manualCapture, processor, localSummarize, fetch:fetcher,native,recorder,now } = {}) {
  let profile = { userID: 'owner-a', email: 'a@northwind.example', calendarConnected: true };
  let coordinatorOptions, coordinator, status = { phase: 'idle' }, statusNotify;
  const settings = new Map(), recordings = [], calls = [], writes = [], snapshots = [], listeners = new Set(), receipts=[];
  const notify = () => { for (const listener of listeners) listener(); };
  const auth = { getIdToken: async () => "fixture", getProfile: () => profile, onStateChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    signOut() { profile = null; notify(); }, disconnectCalendar() { profile = { ...profile, calendarConnected: false }; notify(); },
    signIn: async () => {}, cancelSignIn() {} };
  const store = { getSettings: id => settings.get(id) ?? initial(id), list: id => id===profile?.userID ? recordings : [], hasCompleted: () => false,
    markCompleted: async () => {}, saveSettings: async value => { writes.push(value); settings.set(value.ownerUserID, value); return value; } };
  store.saveContinuationReceipt=async value=>{receipts.push({...value,ownerUserID:value.ownerUserID});return value;};
  store.listContinuationReceipts=ownerUserID=>receipts.filter(item=>item.ownerUserID===ownerUserID);
  store.removeContinuationReceipt=async value=>{for(let i=receipts.length-1;i>=0;i--)if(receipts[i].ownerUserID===value.ownerUserID&&receipts[i].claimID===value.claimID)receipts.splice(i,1);};
  store.rename=async args=>{if(args.ownerUserID!==profile?.userID||!args.isCurrent())throw Error('account changed');const item=recordings.find(recording=>recording.id===args.id);if(!item)throw Error('unavailable');item.title=args.title.trim();};
  store.deleteRecording=async args=>{if(args.ownerUserID!==profile?.userID||!args.isCurrent())throw Error('account changed');if(args.localOnlyConfirmed!==true)throw Error('confirm local only');const index=recordings.findIndex(recording=>recording.id===args.id);if(index<0)throw Error('unavailable');recordings.splice(index,1);};
  const service = createDesktopService({org, auth, store, discoverOutlook, fetch:fetcher ?? (async () => Response.json({events:[]})),
    reminderScheduler, attended, manualCapture, processor, localSummarize,
    discover: discover ?? (async ({auth}) => ({ ownerUserID: auth.getProfile().userID, calendars: [{id:'cal',title:'Work'}], meetings: [
      { id:'one', title:'QA', start:'2026-11-06T15:00:00Z',end:'2026-11-06T16:00:00Z',platform:'google_meet',joinURL:'https://meet.google.com/aaa-bbbb-ccc',attendeeEmails:['private@example.com'] } ] })),
    createCoordinator(options) { coordinatorOptions = options; coordinator = realCoordinator ? createMeetingCoordinator({ ...options,
      native: native ?? { join: async () => { throw Error('Unexpected test join'); }, inspect: async () => {}, close: async () => {} },
      recorder: recorder ?? { start: async () => { throw Error('Unexpected test capture'); }, stop: async () => {} },
      now: now ?? (() => new Date('2026-11-06T10:00:00Z')) }) : {
      getState: () => status, onStateChange: fn => { statusNotify = fn; return () => {}; },
      isAttendedActive:()=>false, isBusy:()=>false,
      refresh: async () => { calls.push('refresh'); }, tick: async () => { calls.push('tick'); },
      cancel: async () => { calls.push('cancel'); }, dispose: async () => { calls.push('dispose'); } }; return coordinator; },
    openExternal: async url => calls.push(url), openProduct: async name => calls.push(name),
    openRecordings: async owner => calls.push(owner), openRecording: async file => calls.push(['play', file]), revealRecording: file => calls.push(['reveal', file]), copyText: text => calls.push(['copy', text]), shareMeeting, exportTrimmedCopy,
    onState: value => snapshots.push(value) });
  return { service, auth, store, coordinator, settings, recordings, calls, writes, snapshots, receipts, coordinatorOptions: () => coordinatorOptions,
    changeOwner(value) { profile = value; notify(); }, status(value) { status = value; statusNotify(value); } };
}
test('a signed-in owner without a calendar can change only the local transcription preference', async () => {
  const f = fixture();
  f.changeOwner({ userID: 'owner-a', email: 'a@northwind.example', calendarConnected: false });
  const saved = { ...initial('owner-a'), automaticMicrophone: true, selection: { useAll: false, ids: ['cal-1'] } };
  f.settings.set('owner-a', saved);
  const payload = { expectedOwnerUserID: 'owner-a', enabled: true };
  const state = await f.service.action('setLocalTranscription', payload);
  assert.equal(state.calendarAvailable, false);
  assert.deepEqual(state.settings, { ...saved, expectedOwnerUserID: 'owner-a', localTranscription: true });
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.service.action('setLocalTranscription', { ...payload, autoJoin: true }), /Choose whether to transcribe/);
  await assert.rejects(f.service.action('setLocalTranscription', { ...payload, expectedOwnerUserID: 'other' }), /account changed/);
  await f.service.action('setLocalTranscription', { ...payload, enabled: false });
  assert.equal(f.service.state().settings.localTranscription, false);
  assert.equal(f.writes.length, 2);
});

test('a durable save announces to its owner and queues only authorized manual transcription', async () => {
  const jobs = [];
  const f = fixture({ processor: { process: async job => jobs.push(job), resume: async () => [], onStateChange: () => {} } });
  const localID = 'a'.repeat(32), unsetID = 'b'.repeat(32), failedID = 'c'.repeat(32);
  f.store.getProcessing = ({ id }) => ({ meeting: { manual: true },
    phase: id === failedID ? 'failed' : 'pending', ...(id !== unsetID ? { transcriptionMode: 'local' } : {}) });
  assert.equal(f.service.state().savedRecordingID, null);
  f.service.recordingSaved({ ownerUserID: 'owner-a', recording: { id: unsetID } });
  assert.equal(f.snapshots.at(-1).savedRecordingID, unsetID);
  assert.deepEqual(jobs, []);
  f.service.recordingSaved({ ownerUserID: 'owner-a', recording: { id: failedID } });
  assert.equal(f.snapshots.at(-1).savedRecordingID, null, 'A partial save cannot keep the previous success visible.');
  assert.deepEqual(jobs, [], 'A failed transcription audio save must not enter the processing queue.');
  f.service.recordingSaved({ ownerUserID: 'owner-a', recording: { id: localID } });
  assert.equal(f.snapshots.at(-1).savedRecordingID, localID);
  assert.deepEqual(jobs, [{ ownerUserID: 'owner-a', id: localID }]);
  f.changeOwner({ userID: 'owner-b', email: 'b@northwind.example', calendarConnected: true });
  f.service.recordingSaved({ ownerUserID: 'owner-a', recording: { id: localID } });
  assert.equal(f.service.state().savedRecordingID, null);
  assert.equal(jobs.length, 1);
});

test('local playback and transcript copy are restricted to the active recording owner', async () => {
  const f = fixture(), id = 'a'.repeat(32);
  f.store.getRecordingPath = request => request.ownerUserID === 'owner-a' && request.id === id ? '/private/meeting.mp4' : null;
  f.store.getProcessing = request => request.ownerUserID === 'owner-a' && request.id === id ? { transcriptComplete: true, text: 'Meeting transcript' } : null;
  await f.service.action('playRecording', { id, expectedOwnerUserID: 'owner-a' });
  await f.service.action('revealRecording', { id, expectedOwnerUserID: 'owner-a' });
  await f.service.action('copyTranscript', { id, expectedOwnerUserID: 'owner-a' });
  assert.deepEqual(f.calls.filter(value => Array.isArray(value)), [['play', '/private/meeting.mp4'], ['reveal', '/private/meeting.mp4'], ['copy', 'Meeting transcript']]);
  await assert.rejects(f.service.action('playRecording', { id, expectedOwnerUserID: 'another-owner' }));
  await assert.rejects(f.service.action('revealRecording', { id, expectedOwnerUserID: 'another-owner' }));
  await assert.rejects(f.service.action('copyTranscript', { id: '../escape', expectedOwnerUserID: 'owner-a' }));
  await assert.rejects(f.service.action('revealRecording', { id: '../escape', expectedOwnerUserID: 'owner-a' }));
  f.changeOwner({ userID: 'owner-b', email: 'b@northwind.example', calendarConnected: true });
  await assert.rejects(f.service.action('playRecording', { id, expectedOwnerUserID: 'owner-a' }));
  await assert.rejects(f.service.action('revealRecording', { id, expectedOwnerUserID: 'owner-a' }));
  await assert.rejects(f.service.action('copyTranscript', { id, expectedOwnerUserID: 'owner-b' }));
});

test('transcript viewer returns only completed text for the active owner and opaque recording ID', async () => {
  const f=fixture(), id='b'.repeat(32);
  f.recordings.push({id,title:'A meeting'});
  f.store.getProcessing=request=>request.ownerUserID==='owner-a'&&request.id===id
    ? {transcriptComplete:true,text:'Transcript body'}:null;
  assert.deepEqual(await f.service.action('getTranscript',{id,expectedOwnerUserID:'owner-a'}),
    {title:'A meeting',text:'Transcript body'});
  await assert.rejects(f.service.action('getTranscript',{id,expectedOwnerUserID:'owner-b'}),/account changed/i);
  await assert.rejects(f.service.action('getTranscript',{id:'../escape',expectedOwnerUserID:'owner-a'}),/transcript is unavailable/i);
  await assert.rejects(f.service.action('getTranscript',{id,expectedOwnerUserID:'owner-a',path:'/tmp/private.txt'}),/transcript is unavailable/i);
  f.store.getProcessing=()=>({transcriptComplete:false,text:'Partial'});
  await assert.rejects(f.service.action('getTranscript',{id,expectedOwnerUserID:'owner-a'}),/transcript is unavailable/i);
});

test('manual transcription requires explicit confirmation and a matching owned manual clip', async()=>{
  const id='c'.repeat(32), processed=[], processor={process:async value=>processed.push(value),onStateChange:()=>()=>{},cancel(){},dispose(){}};
  const f=fixture({processor});
  f.recordings.push({id,title:'Saved window',manualRecording:true});
  f.store.getProcessing=request=>request.ownerUserID==='owner-a'&&request.id===id?{meeting:{manual:true}}:null;
  await assert.rejects(f.service.action('transcribeManualRecording',{id,expectedOwnerUserID:'owner-a'}),/choose a transcription mode/i);
  await assert.rejects(f.service.action('transcribeManualRecording',{id,expectedOwnerUserID:'owner-b',transcriptionConfirmed:true,transcriptionMode:'cloud'}),/account changed/i);
  await assert.rejects(f.service.action('transcribeManualRecording',{id,expectedOwnerUserID:'owner-a',transcriptionConfirmed:true,transcriptionMode:'invalid',transcript:'invented'}),/choose a transcription mode/i);
  await f.service.action('transcribeManualRecording',{id,expectedOwnerUserID:'owner-a',transcriptionConfirmed:true,transcriptionMode:'cloud'});
  assert.deepEqual(processed,[{ownerUserID:'owner-a',id,transcriptionMode:'cloud'}]);
  await f.service.dispose();
});

test('manual capture service actions remain owner-bound and validate picker payloads', async()=>{
  const calls=[];let value={phase:'idle',sources:[]},active=false;
  const manualCapture={state:()=>value,isActive:()=>active,
    list:async owner=>{calls.push(['list',owner]);value={phase:'idle',ownerUserID:owner,sources:[{id:'opaque',title:'Chrome'}]};},
    start:async args=>{calls.push(['start',args]);active=true;value={phase:'capturing',ownerUserID:args.ownerUserID,title:'Chrome'};},
    stop:async owner=>{calls.push(['stop',owner]);active=false;value={phase:'completed',ownerUserID:owner};},clearCatalog(){}};
  const f=fixture({manualCapture});
  await f.service.action('listCaptureWindows',{expectedOwnerUserID:'owner-a'});
  f.status({phase:'capturing'});
  await assert.rejects(f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true}),/current meeting recording/i);
  f.status({phase:'idle'});
  await f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true});
  assert.equal(f.service.state().manualCapture.phase,'capturing');
  await assert.rejects(f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true,hwnd:'123'}),/invalid window recording/i);
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  await assert.rejects(f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true}),/account changed/i);
  assert.equal(f.service.state().manualCapture.phase,'idle','Another account must not see the previous owner capture state.');
  assert.deepEqual(calls,[['list','owner-a'],['start',{ownerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true,includeMicrophone:false,highlightClicks:true}],['stop','owner-a']]);
});

test('denial recovery claims only the current calendar event and records the user-selected existing window',async()=>{
  const now=Date.now(), start=new Date(now-60_000).toISOString(), end=new Date(now+20*60_000).toISOString();
  const eventID='a'.repeat(64), joinURL='https://meet.google.com/abc-defg-hij', requests=[], starts=[];
  const meeting={id:'calendar-occurrence',calendarID:'primary',title:'Design review',start,end,platform:'google_meet',joinURL,
    attendeeEmails:['guest@example.com'],calendar:{calendar_id:'primary',event_id:'google-event',occurrence_start:start}};
  const fetch=async(url,options)=>{
    requests.push({url,options});
    if(options.method==='POST') return {ok:true,redirected:false,url,json:async()=>({status:'begun'})};
    return {ok:true,redirected:false,url,json:async()=>({events:[],cloud_providers:['meet'],cloud_events:[{
      id:eventID,calendar_id:'primary',join_url:joinURL,start,end,status:'failed',failure_category:'lobby_denied',
      room_key:createHash('sha256').update(`${eventID}\0meet.google.com/abc-defg-hij`).digest('hex'),
      failed_at:new Date(Date.now()-20*60_000).toISOString()
    }]})};
  };
  let active=false;
  const manualCapture={state:()=>({phase:active?'capturing':'idle'}),isActive:()=>active,list:async()=>{},
    start:async args=>{starts.push(args);active=true;},stop:async()=>{active=false;},dispose:async()=>{active=false;},clearCatalog(){}};
  const f=fixture({manualCapture,fetch,discover:async({auth})=>({ownerUserID:auth.getProfile().userID,calendars:[],meetings:[meeting]})});
  await f.service.action('saveSettings',{ownerUserID:'owner-a',expectedOwnerUserID:'owner-a',autoJoin:false,participantConsent:true,
    systemAudioConsent:true,meetingReminders:false,localTranscription:false,selection:{useAll:true,ids:[]}});
  await f.service.pulse();
  assert.equal(f.service.state().recoveryFailures.length,0,'The transient notice expires.');
  assert.equal(f.service.state().resumeCandidates.length,1,'An explicit action remains available while the signed meeting is ongoing.');
  await f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true,
    continuationEventID:eventID,participantsConfirmed:true});
  const begin=requests.find(item=>item.options.method==='POST');
  assert.equal(begin.url,`https://meetings.northwind.example/calendar/desktop/${eventID}/continue`);
  assert.deepEqual(JSON.parse(begin.options.body),{action:'begin',claim_id:JSON.parse(begin.options.body).claim_id,participant_consent_attested:true});
  assert.equal(starts.length,1);
  assert.equal(starts[0].sourceID,'opaque');
  assert.equal(starts[0].meeting.calendar.event_id,'google-event');
  assert.equal(starts[0].meeting.attendeeEmails[0],'guest@example.com');
  assert.equal(starts[0].continuation.eventID,eventID);
  assert.equal(starts[0].participantsConfirmed,true);
  assert.equal(Object.hasOwn(starts[0],'url'),false);
  assert.equal(f.service.state().resumeCandidates.length,0,'The active claim suppresses duplicate resume actions.');
  await f.service.dispose();

  const duplicateRequests=[],duplicateStarts=[];
  const duplicate=fixture({fetch:async(url,options)=>{
      duplicateRequests.push({url,options});
      return {ok:true,redirected:false,url,json:async()=>({events:[],cloud_providers:['meet'],cloud_events:[{
        id:eventID,calendar_id:'primary',join_url:joinURL,start,end,status:'failed',failure_category:'lobby_denied',
        room_key:createHash('sha256').update(`${eventID}\0meet.google.com/abc-defg-hij`).digest('hex'),
        failed_at:new Date(Date.now()-20*60_000).toISOString()
      }]})};
    },discover:async({auth})=>({ownerUserID:auth.getProfile().userID,calendars:[],meetings:[meeting]}),
    manualCapture:{state:()=>({phase:'idle'}),isActive:()=>false,list:async()=>{},start:async args=>duplicateStarts.push(args),
      stop:async()=>{},dispose:async()=>{},clearCatalog(){}}});
  duplicate.store.hasCompleted=()=>true;
  await duplicate.service.action('saveSettings',{ownerUserID:'owner-a',expectedOwnerUserID:'owner-a',autoJoin:false,participantConsent:true,
    systemAudioConsent:true,meetingReminders:false,localTranscription:false,selection:{useAll:true,ids:[]}});
  await assert.rejects(duplicate.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true,
    continuationEventID:eventID,participantsConfirmed:true}),/no longer available/i);
  assert.equal(duplicateStarts.length,0);
  assert.equal(duplicateRequests.some(item=>item.options.method==='POST'),false,'a locally completed occurrence must not be claimed again');
  await duplicate.service.dispose();
});

test('signed calendar status does not require local permissions or probe calls when detection is disabled',async()=>{
  const start=new Date(Date.now()-120_000).toISOString(),end=new Date(Date.now()+600_000).toISOString();
  const eventID='d'.repeat(64),joinURL='https://meet.google.com/abc-defg-hij';
  const meeting={id:'local-event',title:'Private review',start,end,joinURL,platform:'google_meet',
    calendar:{calendar_id:'primary',event_id:'google-event'}};
  const event={id:eventID,calendar_id:'primary',start,end,join_url:joinURL,status:'failed',failure_category:'auth',
    failed_at:new Date().toISOString(),room_key:createHash('sha256').update(`${eventID}\0meet.google.com/abc-defg-hij`).digest('hex')};
  for(const consent of [false,true]) {
    let probes=0,locked=false;
    const updates=[];
    const f=fixture({discover:async()=>({ownerUserID:'owner-a',calendars:[],meetings:[meeting]}),
      fetch:async()=>Response.json({events:[],cloud_providers:['google_meet'],cloud_events:[event]}),
      reminderScheduler:{update:value=>updates.push(value),dispose(){}},
      attended:{discover:async()=>{probes++;},suspended:()=>locked,createRouting:()=>({}),
        prompt:{close(){},dispose(){}}}});
    f.settings.set('owner-a',{...initial('owner-a'),systemAudioConsent:consent,participantConsent:consent,attendedCountdown:!consent});
    await f.service.pollAttended();
    await f.service.pulse();
    const notices=updates.at(-1).recordingIssues;
    assert.equal(notices.length,1);
    assert.equal(notices[0].eventID,eventID);
    assert.doesNotMatch(notices[0].message,/sign in|Private review|meet\.google/);
    assert.match(f.service.state().meetings[0].recordingIssue.message,/sign in/);
    assert.deepEqual(f.service.state().resumeCandidates,[]);
    assert.equal(probes,0);
    locked=true;await f.service.pulse();
    assert.deepEqual(updates.at(-1).recordingIssues,[]);
    f.changeOwner(null);
    assert.equal(updates.at(-1).owner,null);
    assert.deepEqual(f.service.state().meetings,[]);
    await f.service.dispose();
  }
});

test('live warnings never authorize another capture and technical recovery rechecks permission before claiming a private segment',async()=>{
  const now=Date.now(), start=new Date(now-61_000).toISOString(), end=new Date(now+20*60_000).toISOString();
  const eventID='e'.repeat(64), joinURL='https://meet.google.com/abc-defg-hij', posts=[], starts=[];
  const meeting={id:'occurrence',calendarID:'primary',title:'Design review',start,end,platform:'google_meet',joinURL,
    attendeeEmails:['guest@example.com'],calendar:{calendar_id:'primary',event_id:'google-event',occurrence_start:start}};
  const event={id:eventID,calendar_id:'primary',join_url:joinURL,start,end,occurrence_end:end,status:'awaiting_admission',
    room_key:createHash('sha256').update(`${eventID}\0meet.google.com/abc-defg-hij`).digest('hex')};
  let consentMode='ask';
  const fetch=async(url,options)=>{
    if(options.method==='POST') {
      const payload=JSON.parse(options.body); posts.push(payload);
      return Response.json({status:payload.action==='begin'?'begun':'released'});
    }
    return Response.json({events:[],cloud_providers:['meet'],cloud_events:[event],consent_mode:consentMode,local_first_approved:false});
  };
  const manualCapture={state:()=>({phase:'idle'}),isActive:()=>false,start:async args=>starts.push(args),dispose:async()=>{}};
  const f=fixture({manualCapture,fetch,discover:async()=>({ownerUserID:'owner-a',calendars:[],meetings:[meeting]})});
  f.settings.set('owner-a',{...initial('owner-a'),participantConsent:true,systemAudioConsent:true});
  const request={expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true,participantsConfirmed:true,continuationEventID:eventID};
  event.status='scheduled';
  await f.service.pulse();
  assert.deepEqual(f.service.state().meetings,[],'No delayed alert when standing consent was not given.');
  consentMode='approved';
  for(const [fields,description] of [[{},/admit/],[{status:'awaiting_admission'},/admit/],[{status:'recording',audio_warning:'prolonged_silence'},/sound/],
    [{capture_stale:true,local_fallback_allowed:true},/out of date/],
    [{status:'failed',failed_at:new Date(now).toISOString(),local_fallback_allowed:true},/couldn’t record the full meeting/],
    [{status:'failed',failure_category:'auth',failed_at:new Date(now).toISOString(),local_fallback_allowed:false},/sign in/]]) {
    Object.assign(event,fields);
    await f.service.pulse();
    const snapshot=f.service.state();
    assert.match(snapshot.meetings[0].recordingIssue.message,description);
    assert.deepEqual(snapshot.resumeCandidates,[]);
    assert.doesNotMatch(JSON.stringify(snapshot),/guest@example|meet\.google/);
    await assert.rejects(f.service.action('startWindowRecording',request),/no longer available/);
  }
  for (const category of ['auth','startup','capture_interrupted']) {
    Object.assign(event,{failure_category:category,local_fallback_allowed:true});
    await f.service.pulse();
    assert.equal(f.service.state().resumeCandidates[0].privateLocalOnly,true);
  }
  await assert.rejects(f.service.action('startWindowRecording',{...request,participantsConfirmed:false}),/permission/);
  await assert.rejects(f.service.action('startWindowRecording',{...request,consentConfirmed:false}),/permission/);
  for(const change of [{local_fallback_allowed:false},{continuation_status:'begun'},{occurrence_end:start}]) {
    const previous={...event}; Object.assign(event,change);
    await assert.rejects(f.service.action('startWindowRecording',request),/no longer available/);
    delete event.continuation_status; Object.assign(event,previous);
  }
  assert.deepEqual(posts,[]); assert.deepEqual(starts,[]);
  await f.service.action('startWindowRecording',request);
  assert.equal(posts.length,1);assert.equal(posts[0].participant_consent_attested,true);
  assert.equal(starts[0].meeting.privateLocalOnly,true);
  assert.deepEqual(starts[0].meeting.attendeeEmails,[]);
  assert.equal(starts[0].meeting.calendar.event_id,'google-event');
  await assert.rejects(f.service.action('startWindowRecording',request),/already active/);
  assert.equal(starts.length,1);
  await f.service.dispose();
});

test('ordinary Windows calendar capture reports completion and exposes its owned local note for same-meeting resume',async()=>{
  const now=Date.now(),start=new Date(now-60_000).toISOString(),end=new Date(now+20*60_000).toISOString();
  const serviceEventID='c'.repeat(64),googleEventID='google-native-id',joinURL='https://meet.google.com/abc-defg-hij',
    roomKey=createHash('sha256').update(`${serviceEventID}\0meet.google.com/abc-defg-hij`).digest('hex'),posts=[];
  let eventState='scheduled',stopReason=null,entryRequired=false;
  const meeting={id:'calendar-capture',calendarID:'primary',title:'Design review',start,end,platform:'google_meet',joinURL,
    attendeeEmails:['guest@example.com'],calendar:{calendar_id:'primary',event_id:googleEventID,occurrence_start:start}};
  const recording={id:'f'.repeat(32),takes:[],title:meeting.title};let completed=false;
  const fetch=async(url,options)=>{
    if(options.method==='POST') {
      const body=JSON.parse(options.body);posts.push({url,body});
      if(url.endsWith('/state')) { eventState=body.state;stopReason=body.stop_reason??null;return {ok:true,redirected:false,url,json:async()=>({status:eventState})}; }
      return {ok:true,redirected:false,url,json:async()=>({status:body.action==='begin'?'begun':'released'})};
    }
    return {ok:true,redirected:false,url,json:async()=>({cloud_providers:['meet'],cloud_events:[],events:[{
      id:serviceEventID,calendar_id:'primary',join_url:joinURL,start,end,status:eventState,capture_provider:'desktop',room_key:roomKey,
      ...(entryRequired?{desktop_entry_required:true}:{}),
      ...(stopReason?{stop_reason:stopReason}:{})
    }]})};
  };
  const starts=[],capture={playable:true,path:'/private/recording.mp4',id:recording.id};let activeTake=false;
  const f=fixture({realCoordinator:true,fetch,discover:async({auth})=>({ownerUserID:auth.getProfile().userID,calendars:[],meetings:[meeting]}),
    native:{join:async()=>({ok:true,state:'joined',sessionId:'a'.repeat(32),hwnd:'123',pid:42}),inspect:async()=>({state:'joined'}),close:async()=>({ok:true,state:'closed'})},
    recorder:{start:async()=>{activeTake=true;return {id:'handle'};},stop:async()=>{activeTake=false;return capture;}},
    manualCapture:{state:()=>({phase:'idle'}),isActive:()=>false,list:async()=>{},
      start:async args=>{starts.push(args);},stop:async()=>{},dispose:async()=>{},clearCatalog(){}},
    now:()=>new Date()});
  const completedEntries=new Map();
  f.store.hasCompleted=({occurrenceKey})=>completedEntries.has(occurrenceKey);
  f.store.markCompleted=async({occurrenceKey})=>{completedEntries.set(occurrenceKey,recording);completed=true;};
  f.store.getCompletedRecordingForOccurrence=({ownerUserID,occurrenceKey,calendarID,eventID:actualEventID})=>ownerUserID==='owner-a'
    &&calendarID==='primary'&&actualEventID===googleEventID&&completedEntries.has(occurrenceKey)?recording:null;
  f.store.list=()=>completed?[recording]:[];
  await f.service.action('saveSettings',{ownerUserID:'owner-a',expectedOwnerUserID:'owner-a',autoJoin:false,participantConsent:true,
    systemAudioConsent:true,meetingReminders:false,localTranscription:false,selection:{useAll:true,ids:[]}});
  await f.service.pulse();
  assert.equal(eventState,'scheduled','The server has no preseeded completion.');
  await f.service.action('joinMeeting',{expectedOwnerUserID:'owner-a',id:meeting.id});
  assert.equal(activeTake,true);
  await f.service.action('stopRecording',{expectedOwnerUserID:'owner-a',stopReason:'user_stopped'});
  assert.equal(activeTake,false);
  const occurrenceKey=meetingOccurrenceKey(meeting);
  assert.equal(completedEntries.has(occurrenceKey),true);
  assert.equal(posts.length,2);
  assert.deepEqual(posts.map(item=>item.body.state),['recording','completed']);
  assert(posts.every(item=>item.url.endsWith(`/calendar/desktop/${serviceEventID}/state`)),'State uses the verified service event ID, not Google’s native event ID.');
  assert.equal(stopReason,'user_stopped');
  await f.service.pulse();
  const candidate=f.service.state().resumeCandidates.find(item=>item.eventID===serviceEventID);
  assert.equal(candidate.recording.id,recording.id,'The ordinary local note is matched on this PC and can resume in place.');
  await f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true,
    resumeEventID:serviceEventID,participantsConfirmed:true});
  assert.equal(starts.length,1);
  assert.equal(starts[0].resumeRecordingID,recording.id);
  assert.equal(starts[0].recordingID,undefined,'A resumed take must not also request a new recording.');
  assert.equal(starts[0].resumeOccurrenceKey,occurrenceKey);
  assert.deepEqual(posts.map(item=>item.body.state??item.body.action),['recording','completed','begin']);
  await f.service.finishContinuation({ownerUserID:'owner-a',continuation:starts[0].continuation,recording:capture,stopReason:'user_stopped'});
  const postCount=posts.length;entryRequired=true;
  assert.equal(await f.coordinatorOptions().reportDesktopState({ownerUserID:'owner-a',meeting,state:'recording'}),false,
    'Local lifecycle reporting skips events that require an /entry reservation.');
  assert.equal(posts.length,postCount);
  await f.service.dispose();
});

test('legacy scheduled auto-join settings never open a meeting as the user',async()=>{
  let active=false,starts=0;
  const manualCapture={state:()=>({phase:active?'capturing':'idle'}),isActive:()=>active,
    list:async()=>{},start:async()=>{starts++;active=true;},stop:async()=>{active=false;},dispose:async()=>{active=false;},clearCatalog(){}};
  const f=fixture({manualCapture});
  const settings={ownerUserID:'owner-a',expectedOwnerUserID:'owner-a',autoJoin:true,participantConsent:true,systemAudioConsent:true,localTranscription:false,
    meetingReminders:false,selection:{useAll:true,ids:[]}};
  await f.service.action('saveSettings',settings);
  await f.service.action('startWindowRecording',{expectedOwnerUserID:'owner-a',sourceID:'opaque',consentConfirmed:true});
  await assert.rejects(f.service.action('joinMeetingLink',{expectedOwnerUserID:'owner-a',url:'https://meet.google.com/aaa-bbbb-ccc',participantsConfirmed:true}),/stop the manual window recording/i);
  assert.equal(starts,1);
  assert.equal(f.coordinatorOptions().getSettings().autoJoin,false);
  assert.equal(f.service.state().settings.autoJoin,false);
  assert.equal(f.settings.get('owner-a').autoJoin,false);
  await f.service.action('stopWindowRecording',{expectedOwnerUserID:'owner-a'});
  assert.equal(f.coordinatorOptions().getSettings().autoJoin,false);
});

test('shutdown awaits a manual capture save even after its active handle is cleared',async()=>{
  const gate=deferred();let complete=false;
  const manualCapture={state:()=>({phase:'saving'}),isActive:()=>false,dispose:()=>gate.promise,clearCatalog(){}};
  const f=fixture({manualCapture});
  const closing=f.service.dispose().then(()=>{complete=true;});
  await settle();assert.equal(complete,false);
  gate.resolve();await closing;assert.equal(complete,true);
});

test('trim export resolves only owner-bound local files and validates a non-destructive range', async () => {
  const exports=[];
  const f=fixture({exportTrimmedCopy:async value=>exports.push(value)}), id='b'.repeat(32);
  f.store.list=owner=>owner==='owner-a'?[{id,title:'Weekly meeting',durationSeconds:12}]:[];
  f.store.getRecordingPath=request=>request.ownerUserID==='owner-a'&&request.id===id?'/private/meeting.mp4':null;
  await f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',start:2.125,end:8.5});
  assert.deepEqual(exports,[{ownerUserID:'owner-a',id,file:'/private/meeting.mp4',title:'Weekly meeting',start:2.125,end:8.5}]);
  await assert.rejects(f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-b',start:2,end:8}),/account changed/i);
  await assert.rejects(f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',start:0,end:12}),/valid trim range/i);
  await assert.rejects(f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',start:11.8,end:12}),/valid trim range/i);
  await assert.rejects(f.service.action('exportTrimmedCopy',{id:'c'.repeat(32),expectedOwnerUserID:'owner-a',start:2,end:8}),/valid trim range/i);
  assert.equal(exports.length,1);
});

test('multi-take export requires an explicit take, labels that take, and blocks single-video sharing', async () => {
  const exports=[];
  const f=fixture({exportTrimmedCopy:async value=>exports.push(value)}), id='e'.repeat(32), first='1'.repeat(32), second='2'.repeat(32);
  f.store.list=owner=>owner==='owner-a'?[{id,title:'Weekly meeting',durationSeconds:12,takes:[
    {id:first,durationSeconds:12},{id:second,durationSeconds:4}]}]:[];
  f.store.getTakePath=request=>request.ownerUserID==='owner-a'&&request.id===id&&request.takeID===second?'/private/meeting-take-2.mp4':null;
  f.store.getRecordingPath=()=>'/private/meeting.mp4';
  await assert.rejects(f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',start:0,end:4}),/choose a take/i);
  await f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',takeID:second,start:0,end:4});
  assert.deepEqual(exports,[{ownerUserID:'owner-a',id,file:'/private/meeting-take-2.mp4',title:'Weekly meeting - Take 2',start:0,end:4}]);
  await assert.rejects(f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',takeID:first,start:0,end:13}),/valid trim range/i);
  await assert.rejects(f.service.action('shareRecording',{id,expectedOwnerUserID:'owner-a'}),/export each labeled take/i);
  assert.equal(exports.length,1);
});

test('shutdown waits for in-flight local trim export to finish before process teardown', async () => {
  const exportGate=deferred(); let exportStarted=false,disposed=false;
  const f=fixture({exportTrimmedCopy:async()=>{exportStarted=true;await exportGate.promise;}}), id='d'.repeat(32);
  f.store.list=owner=>owner==='owner-a'?[{id,title:'Weekly meeting',durationSeconds:12}]:[];
  f.store.getRecordingPath=request=>request.ownerUserID==='owner-a'&&request.id===id?'/private/meeting.mp4':null;
  const exporting=f.service.action('exportTrimmedCopy',{id,expectedOwnerUserID:'owner-a',start:2,end:8});
  await settle(); assert.equal(exportStarted,true);
  const closing=f.service.dispose().then(()=>{disposed=true;});
  await settle(); assert.equal(disposed,false);
  await assert.rejects(f.service.action('refresh'),/shutting down/);
  exportGate.resolve(); await Promise.all([exporting,closing]);
  assert.equal(disposed,true);
});

test('calendar remains visible with auto-join off; renderer snapshot omits private transport data', async () => {
  const f = fixture(); await f.service.pulse();
  const state = f.service.state();
  assert.equal(state.meetings.length, 1); assert.equal(state.settings.autoJoin, false);
  assert.equal(JSON.stringify(state).includes('meet.google.com'), false);
  assert.equal(JSON.stringify(state).includes('private@example.com'), false);
  f.status({ phase:'capturing', ownerUserID:'owner-a', sessionId:'secret', hwnd:'123', reason:null });
  assert.deepEqual(Object.keys(f.service.state().status).sort(), ['message','phase']);
  await f.service.dispose();
});
test('the reminder preference is owner-bound and calendar refresh hands eligible events to the local scheduler', async () => {
  const updates=[];
  const f=fixture({reminderScheduler:{update:value=>updates.push(value),dispose(){}}});
  await f.service.pulse();
  assert.equal(f.service.state().settings.meetingReminders,false);
  assert.equal(updates.at(-1).reminders,false);
  const settings={...initial('owner-a'),meetingReminders:true,expectedOwnerUserID:'owner-a'};
  await f.service.action('saveSettings',settings);
  assert.equal(f.service.state().settings.meetingReminders,true);
  assert.equal(updates.at(-1).owner,'owner-a');
  assert.equal(updates.at(-1).reminders,true);
  assert.equal(updates.at(-1).meetings[0].id,'one');
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  assert.equal(f.service.state().settings.meetingReminders,false);
  assert.equal(updates.at(-1).owner,null);
  await f.service.dispose();
});
test('rejects stale owner and unknown settings/action inputs', async () => {
  const f = fixture();
  await assert.rejects(f.service.action('saveSettings', { ...initial('owner-b'), expectedOwnerUserID:'owner-b' }), /account changed/i);
  await assert.rejects(f.service.action('execute', {url:'https://bad.example'}), /Unknown/);
  assert.equal(f.writes.length, 0);
  await assert.rejects(f.service.action('saveSettings', { ...initial('owner-a'), expectedOwnerUserID:'owner-a', url:'bad' }), /Invalid/);
  await f.service.dispose();
});
test('revocation cancels before a settings write completes; new owner defaults off', async () => {
  const f = fixture();
  const enabled = { ...initial('owner-a'), autoJoin:true, participantConsent:true, systemAudioConsent:true };
  f.settings.set('owner-a', enabled);
  await f.service.action('saveSettings', { ...enabled, participantConsent:false, expectedOwnerUserID:'owner-a' });
  assert.equal(f.calls[0], 'cancel'); assert.equal(f.service.state().settings.autoJoin, false);
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  assert.equal(f.service.state().settings.participantConsent, false);
  assert.equal(f.service.state().meetings.length, 0);
  await f.service.dispose();
});
test('an account change during discovery never displays the previous owner calendar', async () => {
  const gate=deferred();
  const f=fixture({discover:async({auth})=>{
    const id=auth.getProfile().userID;await gate.promise;
    return {ownerUserID:id,calendars:[{id:'old',title:'Old private calendar'}],meetings:[]};
  }});
  const pending=f.service.pulse();await settle();
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  assert.deepEqual(f.service.state().calendars, []);
  gate.resolve();await pending;
  assert.deepEqual(f.service.state().calendars, []);
  assert.equal(f.service.state().error,null);
  await f.service.dispose();
});
test('sign-out stops local capture and only fixed external destinations can be opened', async () => {
  const f = fixture();
  await f.service.action('openLibrary', {url:'https://bad.example'});
  assert.equal(f.calls[0], 'https://library.northwind.example/reel');
  await f.service.action('openRecorder');
  await f.service.action('openNotetaker', {url:'https://bad.example'});
  assert.deepEqual(f.calls.slice(1), ['openRecorder', 'openNotetaker']);
  await f.service.action('signOut');
  assert.equal(f.service.state().profile, null); assert.ok(f.calls.includes('cancel'));
  await assert.rejects(f.service.action('openRecordings'), /sign in/i);
  await f.service.dispose();
});

test('sharing is an explicit owner-bound action and never accepts a renderer URL', async () => {
  const shared=[];
  const f=fixture({shareMeeting:{share:async value=>{shared.push(value);return {uploaded:true};}}});
  await assert.rejects(f.service.action('shareRecording',{id:'recording',url:'https://evil.example',expectedOwnerUserID:'owner-b'}),/account changed/i);
  await assert.rejects(f.service.action('shareRecording',{id:'recording'}),/account changed/i);
  assert.deepEqual(shared,[]);
  await f.service.action('shareRecording',{id:'recording',url:'https://evil.example',expectedOwnerUserID:'owner-a',password:'birdhouse',expiry:'week'});
  assert.deepEqual(shared,[{ownerUserID:'owner-a',id:'recording',password:'birdhouse',expiry:'week'}]);
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  await assert.rejects(f.service.action('shareRecording',{id:'recording',expectedOwnerUserID:'owner-a'}),/account changed/i);
  assert.equal(shared.length,1);
  await f.service.dispose();
});

test('meeting share access updates are owner-bound and accept only settings, never URLs', async () => {
  const updates=[];
  const f=fixture({shareMeeting:{share:async()=>{},updateAccess:async value=>updates.push(value)}});
  await assert.rejects(f.service.action('updateMeetingShareAccess',{id:'a'.repeat(32),expectedOwnerUserID:'owner-b',password:'changed-password'}),/account changed/i);
  await assert.rejects(f.service.action('updateMeetingShareAccess',{id:'a'.repeat(32),expectedOwnerUserID:'owner-a',url:'https://evil.example'}),/invalid meeting link settings/i);
  await f.service.action('updateMeetingShareAccess',{id:'a'.repeat(32),expectedOwnerUserID:'owner-a',password:'changed-password',expiry:'day'});
  assert.deepEqual(updates,[{ownerUserID:'owner-a',id:'a'.repeat(32),password:'changed-password',expiry:'day'}]);
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  await assert.rejects(f.service.action('updateMeetingShareAccess',{id:'a'.repeat(32),expectedOwnerUserID:'owner-a'}),/account changed/i);
  assert.equal(updates.length,1);
});

test('rename and delete are owner-bound, reject renderer paths, and confirm local-only removal', async () => {
  const f=fixture(); f.recordings.push({id:'a'.repeat(32),title:'Legacy meeting'});
  const expectedOwnerUserID='owner-a', id='a'.repeat(32);
  await assert.rejects(f.service.action('renameRecording',{id,title:'Changed',expectedOwnerUserID:'owner-b'}),/account changed/i);
  await assert.rejects(f.service.action('renameRecording',{id,title:'Changed',path:'C:\\private.mp4',expectedOwnerUserID}),/invalid recording title/i);
  await assert.rejects(f.service.action('deleteRecording',{id,expectedOwnerUserID}),/local copy/i);
  await f.service.action('renameRecording',{id,title:'  New title  ',expectedOwnerUserID});
  assert.equal(f.service.state().recordings[0].title,'New title');
  await f.service.action('deleteRecording',{id,localOnlyConfirmed:true,expectedOwnerUserID});
  assert.deepEqual(f.service.state().recordings,[]);
  await f.service.dispose();
});

test('on-device summary requires an owner-matched local transcript and never delivers it',async()=>{
  const id='c'.repeat(32),generated='The walkthrough filters the dashboard by region. It exports the selected revenue report.';
  let processing={phase:'completed',localOnly:true,transcriptComplete:true,text:'A walkthrough of filtering the sales dashboard by region, then exporting the quarterly revenue report.',
    segments:[{start:0,end:8,text:'A walkthrough of filtering the sales dashboard by region, then exporting the quarterly revenue report.'}]};
  let inferenceInput;const f=fixture({localSummarize:async value=>{
    inferenceInput=value;return{text:generated,engine:'T5-CNN-25K q8'};
  }});f.recordings.push({id,title:'Walkthrough',durationSeconds:8});
  f.store.getProcessing=args=>args.ownerUserID==='owner-a'&&args.id===id?structuredClone(processing):null;
  f.store.saveProcessing=async args=>{assert.equal(args.ownerUserID,'owner-a');assert.equal(args.id,id);processing=structuredClone(args.processing);};
  await f.service.action('generateLocalSummary',{id,summaryConfirmed:true,expectedOwnerUserID:'owner-a'});
  assert.equal(inferenceInput.ownerUserID,'owner-a');assert.equal(inferenceInput.id,id);
  assert.match(inferenceInput.text,/\[0:00\] A walkthrough of filtering the sales dashboard/u);
  assert.equal(processing.summary,generated);assert.equal(processing.summaryEngine,'t5-cnn-25k-local');
  assert.equal(processing.phase,'completed');assert.equal(processing.localOnly,true);
  assert.deepEqual(f.calls,[],'Summary generation must not trigger cloud service or delivery calls.');
  await assert.rejects(f.service.action('generateLocalSummary',{id,summaryConfirmed:true,expectedOwnerUserID:'owner-b'}),/account changed/i);
  await f.service.dispose();
});

test('on-device summary failure preserves deterministic local notes',async()=>{
  const id='d'.repeat(32);let processing={phase:'completed',localOnly:true,transcriptComplete:true,
    text:'A walkthrough of reviewing the customer support queue and exporting the weekly response-time report.',
    segments:[{start:0,end:6,text:'A walkthrough of reviewing the customer support queue and exporting the weekly response-time report.'}]};
  const f=fixture({localSummarize:async()=>{throw Error('model unavailable');}});f.recordings.push({id,title:'Walkthrough',durationSeconds:6});
  f.store.getProcessing=args=>args.ownerUserID==='owner-a'&&args.id===id?structuredClone(processing):null;
  f.store.saveProcessing=async args=>{processing=structuredClone(args.processing);};
  await f.service.action('generateLocalSummary',{id,summaryConfirmed:true,expectedOwnerUserID:'owner-a'});
  assert.equal(processing.summaryEngine,'extractive-local');assert.ok(processing.summary);
  assert.equal(processing.phase,'completed');await f.service.dispose();
});

test('a delayed older enable cannot persist after a newer disable that matches the temporary cache', async () => {
  const f = fixture(), cancellation = deferred();
  const enabled = { ...initial('owner-a'), autoJoin:true, participantConsent:true, systemAudioConsent:true };
  f.settings.set('owner-a', enabled);
  f.coordinator.cancel = () => cancellation.promise;
  const next = { ...enabled, selection:{useAll:false,ids:['new']}, expectedOwnerUserID:'owner-a' };
  const older = f.service.action('saveSettings', next);
  const newer = f.service.action('saveSettings', { ...next, autoJoin:false });
  await settle(); assert.equal(f.writes.length, 0);
  cancellation.resolve(); await Promise.all([older, newer]);
  assert.deepEqual(f.writes.map(value => value.autoJoin), [false, false]);
  assert.equal(f.settings.get('owner-a').autoJoin, false);
  assert.equal(f.service.state().settings.autoJoin, false);
  await f.service.dispose();
});

test('shutdown waits for durable consent revocation and refuses new actions while saving', async () => {
  const f = fixture(), disk = deferred();
  const enabled = { ...initial('owner-a'), autoJoin:true, participantConsent:true, systemAudioConsent:true };
  f.settings.set('owner-a', enabled);
  const save = f.store.saveSettings;
  f.store.saveSettings = async value => { await disk.promise; return save(value); };
  const revocation = f.service.action('saveSettings', { ...enabled, autoJoin:false, participantConsent:false, expectedOwnerUserID:'owner-a' });
  await settle();
  let disposed = false;
  const closing = f.service.dispose().then(() => { disposed = true; });
  await settle();
  assert.equal(disposed, false);
  await assert.rejects(f.service.action('refresh'), /shutting down/);
  disk.resolve(); await Promise.all([revocation, closing]);
  assert.equal(f.settings.get('owner-a').participantConsent, false);
  assert.equal(disposed, true);
});

test('an account change never emits the previous owner calendar through a coordinator auth callback', async () => {
  const f = fixture({ realCoordinator:true });
  await f.service.pulse();
  assert.equal(f.service.state().meetings.length, 1);
  f.snapshots.length = 0;
  f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
  assert.ok(f.snapshots.length >= 2, 'Both real coordinator and service auth listeners emitted');
  assert.ok(f.snapshots.every(value => value.profile.userID === 'owner-b' && value.meetings.length === 0 && value.calendars.length === 0));
  await f.service.dispose();
});

test('shutdown skips stale queued enables but persists revocations to their original owner', async () => {
  for (const revoking of [false, true]) {
    const f = fixture(), cancellation = deferred();
    const enabled = { ...initial('owner-a'), autoJoin:true, participantConsent:true, systemAudioConsent:true };
    f.settings.set('owner-a', revoking ? enabled : initial('owner-a'));
    f.coordinator.cancel = () => cancellation.promise;
    const saving = f.service.action('saveSettings', { ...enabled, autoJoin:!revoking, participantConsent:!revoking, expectedOwnerUserID:'owner-a' });
    saving.catch(() => {});
    f.changeOwner({userID:'owner-b',email:'b@northwind.example',calendarConnected:true});
    const closing = f.service.dispose();
    cancellation.resolve();
    await assert.rejects(saving, /account changed/i); await closing;
    assert.equal(f.writes.length, revoking ? 1 : 0);
    assert.ok(f.writes.every(value => value.autoJoin === false), 'scheduled desktop entry stays disabled');
    if (revoking) {
      assert.equal(f.settings.get('owner-a').participantConsent, false);
      assert.equal(f.settings.get('owner-a').autoJoin, false);
    }
    assert.equal(f.settings.has('owner-b'), false);
  }
});

test('failed consent persistence blocks quit without disposing the coordinator; saving can be retried', async()=>{
  const f=fixture();
  const enabled={...initial('owner-a'),autoJoin:true,participantConsent:true,systemAudioConsent:true};
  f.settings.set('owner-a',enabled);
  const save=f.store.saveSettings;
  f.store.saveSettings=async()=>{throw Error('Disk write failed');};
  const off={...enabled,autoJoin:false,participantConsent:false,expectedOwnerUserID:'owner-a'};
  await assert.rejects(f.service.action('saveSettings',off),/Disk/);
  await assert.rejects(f.service.dispose(),cause=>cause.code==='settings_not_saved');
  assert.equal(f.calls.includes('dispose'),false);
  assert.equal(f.service.state().settings.autoJoin,false);
  f.store.saveSettings=save;
  await f.service.action('saveSettings',off);await f.service.dispose();
  assert.equal(f.settings.get('owner-a').participantConsent,false);
  assert.equal(f.calls.includes('dispose'),true);
});

test('local capture checks continue while calendar discovery is stalled',async()=>{
  const gate=deferred();
  const f=fixture({discover:async({auth})=>{
    const ownerUserID=auth.getProfile().userID;await gate.promise;
    return {ownerUserID,calendars:[],meetings:[]};
  }});
  const discovery=f.service.pulse();await settle();
  f.status({phase:'capturing',ownerUserID:'owner-a'});
  const polling=f.service.pulse();await settle();
  const checked=f.calls.includes('tick');
  gate.resolve();await Promise.all([discovery,polling]);await f.service.dispose();
  assert.equal(checked,true,'A pending cloud read must not delay local deadline/call-state checks');
});

test('coordinator refresh rechecks cloud ownership of cached Google discovery before any native Teams join', async () => {
  const profile={userID:'owner-a',email:'a@example.com',calendarConnected:true};
  const settings={...initial('owner-a'),autoJoin:true,participantConsent:true,systemAudioConsent:true};
  const joins=[], requests=[];
  let discoveries=0, unavailable=false;
  const auth={getProfile:()=>profile,getIdToken:async()=> 'firebase-routing-token',
    onStateChange:()=>()=>{},cancelSignIn:()=>{}};
  const service=createDesktopService({org,auth,
    store:{getSettings:()=>settings,list:()=>[],hasCompleted:()=>false,markCompleted:async()=>{}},
    discover:async()=> { discoveries++;return {ownerUserID:'owner-a',calendars:[],meetings:[{
      id:'teams-copy',calendarID:'primary',title:'Teams call',platform:'teams',
      joinURL:'https://teams.microsoft.com/meet/123?context=local',
      start:'2026-11-06T10:00:00Z',end:'2026-11-06T11:00:00Z'
    }]}; },
    fetch:async(url,options)=>{
      requests.push({url,options});
      if(unavailable) throw Error('unavailable');
      // Ownership changes between the UI discovery and the coordinator refresh.
      return {ok:true,redirected:false,json:async()=>requests.length===1 ? {events:[]} : {
        events:[],cloud_providers:[],cloud_events:[{join_url:'https://teams.microsoft.com/meet/123?context=cloud',start:'2026-11-06T10:00:00Z'}]
      }};
    },
    createCoordinator:options=>createMeetingCoordinator({...options,
      native:{join:async args=>{joins.push(args);throw Error('Must not join cloud-owned Teams');},inspect:async()=>{},close:async()=>{}},
      recorder:{start:async()=>{throw Error('Must not record');},stop:async()=>{}},
      now:()=>new Date('2026-11-06T10:00:00Z')})});
  await service.pulse();
  assert.equal(discoveries,1);
  assert.deepEqual(joins,[],'a cloud-owned Teams occurrence must never reach native join');
  assert.equal(requests.length,1,'scheduled desktop entry does not run a native join policy');
  for(const {url,options} of requests) {
    assert.equal(url,'https://meetings.northwind.example/calendar/desktop?bot_first=1');
    assert.equal(options.headers.Authorization,'Bearer firebase-routing-token');
    assert.equal(options.redirect,'error');
  }
  await service.pulse();
  assert.equal(service.state().meetings.length,0,'cached raw Teams is re-filtered on every pulse');
  assert.equal(discoveries,1);
  unavailable=true;
  await service.pulse();
  assert.deepEqual(joins,[]);
  assert.match(service.state().status.message,/Teams.*paused/i);
  assert.match(service.state().error,/Teams.*paused/i);
  assert.equal(JSON.stringify(service.state()).includes('firebase-routing-token'),false);
  await service.dispose();
});

test('a manual join accepts only an owner and opaque calendar ID and rechecks cloud routing', async () => {
  const joins = [];
  let cloudOwned = false;
  const profile = { userID: 'owner-a', email: 'a@northwind.example', calendarConnected: true };
  const meeting = { id: 'meeting-one', calendarID: 'cal', title: 'QA', start: '2026-11-06T15:00:00Z',
    end: '2026-11-06T16:00:00Z', platform: 'google_meet', joinURL: 'https://meet.google.com/aaa-bbbb-ccc' };
  const settings = { ...initial(profile.userID), participantConsent: true, systemAudioConsent: true };
  const auth = { getProfile: () => profile, getIdToken: async () => 'fixture-token', onStateChange: () => () => {},
    cancelSignIn() {} };
  const service = createDesktopService({ org, auth,
    store: { getSettings: () => settings, list: () => [], hasCompleted: () => false, markCompleted: () => {} },
    discover: async () => ({ ownerUserID: profile.userID, calendars: [], meetings: [meeting] }),
    fetch: async () => Response.json({ events: [], cloud_providers: [], cloud_events: cloudOwned
      ? [{ join_url: meeting.joinURL, start: meeting.start }] : [] }),
    createCoordinator: options => createMeetingCoordinator({ ...options,
      native: { join: async args => { joins.push(args); return { state: 'sign_in_required' }; }, inspect: async () => {}, close: async () => {} },
      recorder: { start: async () => { assert.fail('No verified joined window'); }, stop: async () => {} },
      now: () => new Date('2026-11-06T14:50:00Z') })
  });
  await service.pulse();
  assert.equal(service.state().meetings[0].id, meeting.id);
  const selection = { id: meeting.id, expectedOwnerUserID: profile.userID };
  await assert.rejects(service.action('joinMeeting', { ...selection, url: meeting.joinURL }), /Invalid meeting request/);
  await assert.rejects(service.action('joinMeeting', { id: meeting.id }), /account changed/);
  cloudOwned = true;
  await assert.rejects(service.action('joinMeeting', selection), /no longer available/);
  assert.deepEqual(joins, []);
  cloudOwned = false;
  await service.action('joinMeeting', selection);
  assert.equal(joins.length, 1);
  assert.equal(joins[0].url, meeting.joinURL);
  assert.equal(service.state().status.phase, 'failed');
  await service.dispose();
});

test('pasted meeting links can record without a calendar, recertify cloud routing, and never carry invitees', async () => {
  const joins = [], capture = [], saved = [];
  let profile = { userID: 'owner-a', email: 'a@northwind.example', calendarConnected: false };
  const authListeners = [];
  let cloudOwned = true, routingGate;
  const orgMeet = 'https://meet.google.com/aaa-bbbb-ccc';
  const instant = '2026-11-06T14:50:00Z';
  const auth = { getProfile: () => profile, getIdToken: async () => 'fixture-token',
    onStateChange: fn => { authListeners.push(fn); return () => {}; }, cancelSignIn() {} };
  const service = createDesktopService({ org, auth,
    store: { getSettings: owner => initial(owner), list: () => [], hasCompleted: () => false,
      markCompleted: data => { saved.push(data); } },
    discover: async () => assert.fail('A pasted link needs no local calendar connection'),
    fetch: async (_, options) => {
      assert.equal(options.signal instanceof AbortSignal, true);
      if (routingGate) await routingGate.promise;
      return Response.json({ events: [], cloud_providers: [], cloud_events: cloudOwned
        ? [{ join_url: orgMeet + '?authuser=1', start: '2026-11-06T14:40:00Z', end: '2026-11-06T15:00:00Z' }] : [] });
    },
    createCoordinator: options => createMeetingCoordinator({ ...options,
      native: { join: async args => { joins.push(args); return { ok: true, state: 'joined', sessionId: 'a'.repeat(32), hwnd: '40', pid: 123 }; },
        inspect: async () => ({ ok: true, state: 'in_call' }), close: async () => ({ ok: true, state: 'closed' }) },
      recorder: { start: async args => { capture.push(args); return {}; },
        stop: async () => ({ path: 'local-recording.mp4', playable: true }) },
      now: () => new Date(instant) })
  });
  const request = { url: 'https://meet.google.com/meet/aaa-bbbb-ccc/', expectedOwnerUserID: 'owner-a', participantsConfirmed: true };
  await assert.rejects(service.action('joinMeetingLink', { ...request, participantsConfirmed: false }), /confirm/);
  await assert.rejects(service.action('joinMeetingLink', { ...request, url: 'https://example.com/meet' }), /Use a direct/);
  await assert.rejects(service.action('joinMeetingLink', request), /unavailable/);
  assert.deepEqual(joins, []);

  cloudOwned = false;
  await service.action('joinMeetingLink', { ...request, includeMicrophone: true });
  assert.equal(joins.length, 1);
  assert.equal(capture[0].ownerUserID, 'owner-a');
  assert.equal(capture[0].microphone, true);
  assert.equal(capture[0].meeting.calendar, null);
  assert.deepEqual(capture[0].meeting.attendeeEmails, []);
  assert.equal(JSON.stringify(service.state()).includes(orgMeet), false);
  await service.pulse();
  assert.equal(service.state().status.phase, 'capturing');
  await assert.rejects(service.action('stopRecording', { expectedOwnerUserID: 'owner-stale' }), /account changed/);
  assert.equal(saved.length, 0);
  assert.equal(service.state().status.phase, 'capturing');
  await service.action('stopRecording', { expectedOwnerUserID: 'owner-a' });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].ownerUserID, 'owner-a');

  routingGate = deferred();
  const joining = service.action('joinMeetingLink', request);
  const rejected = assert.rejects(joining, /account or recording settings changed/);
  await settle();
  profile = { ...profile, userID: 'owner-b', email: 'b@northwind.example' };
  for (const listener of authListeners) listener();
  routingGate.resolve();
  await rejected;
  assert.equal(joins.length, 1);
  await service.dispose();
});

test('switching calendar sources requires fresh consent and holds back old settings writes',async()=>{
  const f=fixture({discoverOutlook:async({auth})=>({ownerUserID:auth.getProfile().userID,
    calendars:[{id:'outlook:default',title:'Outlook'}],meetings:[]})});
  await f.service.action('disconnectCalendar');
  const enabled=await f.service.action('setCalendarSource',{expectedOwnerUserID:'owner-a',source:'outlook'});
  assert.equal(enabled.calendarAvailable,true);
  assert.equal(enabled.profile.calendarConnected,false);
  assert.equal(enabled.settings.autoJoin,false);
  assert.equal(enabled.settings.participantConsent,false);
  assert.equal(enabled.calendars[0].id,'outlook:default');
  await assert.rejects(f.service.action('saveSettings',{...initial('owner-a'),expectedOwnerUserID:'owner-a'}),/source changed/);
  const disabled=await f.service.action('setCalendarSource',{expectedOwnerUserID:'owner-a',source:'google'});
  assert.equal(disabled.calendarAvailable,false);
  assert.deepEqual(disabled.calendars,[]);
});

test('Recorder launches the configured capture screen directly on trusted organization hosts', () => {
  const tabRecorderURL = org.viewerBase + '/recorder/capture';
  const config = { ...org, tabRecorderURL };
  assert.deepEqual(desktopBrowserAppArguments('openRecorder', config), ['--app=' + tabRecorderURL]);
  assert.equal(desktopProductURL('openNotetaker', config), org.webBase + '/notetaker');
  for (const url of ['https://other.example/capture', tabRecorderURL + '?mode=meeting', 'http://library.northwind.example/capture']) {
    assert.throws(() => desktopProductURL('openRecorder', { ...org, tabRecorderURL: url }));
  }
});
