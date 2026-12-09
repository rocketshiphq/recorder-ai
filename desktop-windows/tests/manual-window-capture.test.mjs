import test from 'node:test';
import assert from 'node:assert/strict';
import { createManualWindowCapture } from '../src/manual-window-capture.mjs';

function fixture() {
  const thumbnail = { isEmpty:()=>false, getSize:()=>({width:192,height:120}), toDataURL:()=> 'data:image/png;base64,cHJldmlldw==' };
  let profile={userID:'owner-a'}, sources=[{id:'window:101:0',name:'Chrome — Product demo',thumbnail},
    {id:'screen:0:0',name:'Entire screen'}, {id:'window:202:0',name:'Settings'}];
  const calls=[];
  const desktopCapturer={getSources:async query=>{calls.push(['sources',query]);return sources;}};
  const recorder={discard:async handle=>calls.push(['discard',handle]),start:async args=>{calls.push(['start',args]);return {handle:1};},setPaused:async (handle,paused)=>calls.push(['setPaused',handle,paused]),stop:async handle=>calls.push(['stop',handle])};
  const controller=createManualWindowCapture({desktopCapturer,recorder,getProfile:()=>profile});
  return {controller,calls,setSources:value=>{sources=value;},setProfile:value=>{profile=value;}};
}

test('picker exposes opaque window choices and captures only the revalidated exact HWND',async()=>{
  const f=fixture(), choices=await f.controller.list('owner-a');
  assert.deepEqual(choices.map(choice=>choice.title),['Chrome — Product demo','Settings']);
  assert.equal(choices[0].preview,'data:image/png;base64,cHJldmlldw==');
  assert.equal(choices[1].preview,undefined);
  assert.deepEqual(f.calls[0][1],{types:['window'],thumbnailSize:{width:192,height:120}});
  assert.ok(choices.every(choice=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(choice.id)
    && !choice.id.startsWith('window:')));
  await assert.rejects(f.controller.start({ownerUserID:'owner-a',sourceID:choices[0].id,consentConfirmed:false}),/permission/);
  await f.controller.start({ownerUserID:'owner-a',sourceID:choices[0].id,consentConfirmed:true});
  const start=f.calls.find(call=>call[0]==='start')[1];
  assert.equal(start.hwnd,'101'); assert.equal(start.manual,true); assert.equal(start.ownerUserID,'owner-a');
  assert.equal(start.title,'Chrome — Product demo'); assert.equal(start.sourceName,'Chrome — Product demo'); assert.deepEqual(start.meeting,{manual:true});
  assert.equal(start.systemAudio,true); assert.equal(start.microphone,false); assert.equal(start.highlightClicks,true);
  assert.equal(Object.hasOwn(start,'pid'),false);
  assert.deepEqual(f.controller.state(),{phase:'capturing',ownerUserID:'owner-a',title:'Chrome — Product demo',canRestart:true});
  await f.controller.stop('owner-a');
  assert.deepEqual(f.calls.at(-1),['stop',{handle:1}]);
  assert.equal(f.controller.state().phase,'completed');
});

test('manual capture honors the user disabling click highlights',async()=>{
  const f=fixture(), [choice]=await f.controller.list('owner-a');
  await f.controller.start({ownerUserID:'owner-a',sourceID:choice.id,consentConfirmed:true,highlightClicks:false});
  assert.equal(f.calls.find(call=>call[0]==='start')[1].highlightClicks,false);
});

test('cancelling linked capture during startup releases its continuation claim',async()=>{
  let releaseStart; const startGate=new Promise(resolve=>{releaseStart=resolve;}),finished=[];
  const continuation={eventID:'a'.repeat(64),claimID:'11111111-1111-4111-8111-111111111111'};
  const meeting={title:'Design review',joinURL:'https://meet.google.com/abc-defg-hij',attendeeEmails:[],calendar:{calendar_id:'primary',event_id:'event-1'}};
  const controller=createManualWindowCapture({
    desktopCapturer:{getSources:async()=>[{id:'window:101:0',name:'Meet — Design review'}]},
    recorder:{start:async()=>startGate,stop:async()=>({playable:false})},
    getProfile:()=>({userID:'owner-a'}),verifyMeetingWindow:async()=>true,onFinished:async info=>finished.push(info)
  });
  const [choice]=await controller.list('owner-a');
  const starting=controller.start({ownerUserID:'owner-a',sourceID:choice.id,consentConfirmed:true,
    meeting,continuation,participantsConfirmed:true});
  await new Promise(resolve=>setImmediate(resolve));
  await controller.stop('owner-a');
  assert.ok(finished.some(info=>info.continuation===continuation&&info.stopReason==='capture_failed'));
  releaseStart({handle:2});
  await assert.rejects(starting,/account changed/i);
});

test('a linked recording never starts from an unverified window and explicit resume rechecks the room',async()=>{
  const meeting={title:'Design review',joinURL:'https://meet.google.com/abc-defg-hij',calendar:{calendar_id:'primary',event_id:'event-1'}};
  const continuation={eventID:'a'.repeat(64),claimID:'11111111-1111-4111-8111-111111111111'};
  const checks=[], calls=[], finished=[];
  let verified=false;
  const controller=createManualWindowCapture({
    desktopCapturer:{getSources:async()=>[{id:'window:101:0',name:'Meet — Design review'}]},
    recorder:{start:async()=>{calls.push('start');return {handle:2};},stop:async()=>({playable:true}),
      setPaused:async(_handle,paused)=>calls.push(paused)},
    getProfile:()=>({userID:'owner-a'}),
    verifyMeetingWindow:async request=>{checks.push(request);return verified;},
    onFinished:async info=>finished.push(info),
  });
  const args={ownerUserID:'owner-a',consentConfirmed:true,meeting,continuation,participantsConfirmed:true};
  let [choice]=await controller.list('owner-a');
  await assert.rejects(controller.start({...args,sourceID:choice.id}),/couldn’t verify/i);
  assert.deepEqual(calls,[]);
  assert.equal(finished[0].continuation,continuation);
  verified=true;
  [choice]=await controller.list('owner-a');
  await controller.start({...args,sourceID:choice.id});
  await controller.setPaused('owner-a',true);
  verified=false;
  await assert.rejects(controller.setPaused('owner-a',false),/original call could not be verified/i);
  assert.deepEqual(calls,['start',true]);
  assert.deepEqual(checks,Array(3).fill({hwnd:'101',url:meeting.joinURL}));
  await controller.stop('owner-a');
  assert.equal(finished.at(-1).continuation,continuation);
  assert.equal(finished.at(-1).recording.playable,true);
  assert.equal(finished.at(-1).stopReason,'user_stopped');
});

test('stale choices, changed accounts, non-window sources, and vanished targets fail closed',async()=>{
  const f=fixture(), choices=await f.controller.list('owner-a');
  await assert.rejects(f.controller.start({ownerUserID:'owner-b',sourceID:choices[0].id,consentConfirmed:true}),/sign in/i);
  await assert.rejects(f.controller.start({ownerUserID:'owner-a',sourceID:'window:999:0',consentConfirmed:true}),/refresh/i);
  f.setSources([{id:'window:202:0',name:'Other'}]);
  const [stale]=await f.controller.list('owner-a');
  f.setSources([{id:'window:303:0',name:'Replaced'}]);
  await assert.rejects(f.controller.start({ownerUserID:'owner-a',sourceID:stale.id,consentConfirmed:true}),/no longer available/i);
  f.setSources([{id:'window:101:0',name:'Chrome'}]);
  const current=await f.controller.list('owner-a');
  f.setSources([{id:'window:101:0',name:'Reused window handle'}]);
  await assert.rejects(f.controller.start({ownerUserID:'owner-a',sourceID:current[0].id,consentConfirmed:true}),/no longer available/i);
  f.setSources([{id:'window:101:0',name:'Chrome'}]);
  const latest=await f.controller.list('owner-a');
  f.setProfile({userID:'owner-b'});
  await assert.rejects(f.controller.start({ownerUserID:'owner-a',sourceID:latest[0].id,consentConfirmed:true}),/sign in/i);
});

test('stop during startup aborts and does not later report a stale recording',async()=>{
  const f=fixture(); let release;
  f.calls.length=0;
  const gate=new Promise(resolve=>{release=resolve;});
  const ctrl=createManualWindowCapture({desktopCapturer:f.controller?{getSources:async()=>[{id:'window:303:0',name:'Browser'}]}:null,
    recorder:{start:async()=>gate,stop:async()=>{}},getProfile:()=>({userID:'owner-a'})});
  const [choice]=await ctrl.list('owner-a');
  const starting=ctrl.start({ownerUserID:'owner-a',sourceID:choice.id,consentConfirmed:true});
  await new Promise(resolve=>setImmediate(resolve));
  await ctrl.stop('owner-a');
  release({handle:2});
  await assert.rejects(starting,/account changed/i);
  assert.equal(ctrl.state().phase,'cancelled');
});

test('the picker omits windows owned by the Reel process',async()=>{
  const controller=createManualWindowCapture({desktopCapturer:{getSources:async()=>[
    {id:'window:101:0',name:'Reel Companion'}, {id:'window:202:0',name:'Chrome'}]},
    recorder:{start:async()=>({}),stop:async()=>{}},getProfile:()=>({userID:'owner-a'}),getExcludedWindowHandles:()=>['101']});
  const choices=await controller.list('owner-a');
  assert.deepEqual(choices.map(value=>value.title),['Chrome']);
});

test('dispose aborts startup and waits for an in-flight save',async()=>{
  const sourceGate=deferred(),saveGate=deferred();let calls=0;
  const desktopCapturer={getSources:async()=>++calls===1?[{id:'window:404:0',name:'Browser'}]:sourceGate.promise};
  const recorder={start:async()=>({handle:1}),stop:async()=>saveGate.promise};
  const controller=createManualWindowCapture({desktopCapturer,recorder,getProfile:()=>({userID:'owner-a'})});
  const [choice]=await controller.list('owner-a');
  const starting=controller.start({ownerUserID:'owner-a',sourceID:choice.id,consentConfirmed:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(controller.isActive(),true);
  const shutdown=controller.dispose();
  sourceGate.resolve([{id:'window:404:0',name:'Browser'}]);
  await assert.rejects(starting,/account changed/i);
  await shutdown;
  assert.equal(controller.isActive(),false);

  const capture=createManualWindowCapture({desktopCapturer:{getSources:async()=>[{id:'window:405:0',name:'Browser'}]},
    recorder:{start:async()=>({handle:2}),stop:async()=>saveGate.promise},getProfile:()=>({userID:'owner-a'})});
  const [savedChoice]=await capture.list('owner-a');
  await capture.start({ownerUserID:'owner-a',sourceID:savedChoice.id,consentConfirmed:true});
  const stopping=capture.stop('owner-a');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(capture.isActive(),true,'The recorder stays busy until its save settles.');
  await assert.rejects(capture.stop('owner-b'),/another signed-in account/i);
  let disposed=false;const dispose=capture.dispose().then(()=>{disposed=true;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(disposed,false);
  saveGate.resolve();await Promise.all([stopping,dispose]);
  assert.equal(disposed,true);assert.equal(capture.isActive(),false);
});

function deferred(){let resolve;const promise=new Promise(yes=>{resolve=yes;});return {promise,resolve};}

test('explicit microphone choice and pause controls are scoped to the selected recording owner',async()=>{
  const f=fixture(), [choice]=await f.controller.list('owner-a');
  await f.controller.start({ownerUserID:'owner-a',sourceID:choice.id,consentConfirmed:true,includeMicrophone:true});
  assert.equal(f.calls.find(([type])=>type==='start')[1].microphone,true);
  await assert.rejects(f.controller.setPaused('owner-b',true),/sign in/i);
  await f.controller.setPaused('owner-a',true);
  assert.equal(f.controller.state().phase,'paused');
  await f.controller.setPaused('owner-a',false);
  assert.equal(f.controller.state().phase,'capturing');
  await f.controller.setPaused('owner-a',true);
  await f.controller.stop('owner-a');
  assert.equal(f.controller.state().phase,'completed');
});

test('restarting a paused standalone capture discards the old take and preserves source and microphone', async () => {
  const f = fixture();
  const [choice] = await f.controller.list('owner-a');
  await f.controller.start({ownerUserID:'owner-a',sourceID:choice.id,consentConfirmed:true,includeMicrophone:true});
  await f.controller.setPaused('owner-a',true);
  assert.throws(() => f.controller.restart('owner-b'), /Sign in/);
  await f.controller.restart('owner-a');
  const starts = f.calls.filter(([kind]) => kind === 'start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1][1], starts[0][1]);
  assert.equal(f.controller.state().phase, 'capturing');
  assert.equal(f.calls.filter(([kind]) => kind === 'discard').length, 1);
  assert.equal(f.calls.some(([kind]) => kind === 'stop'), false);
  await f.controller.stop('owner-a');
  assert.equal(f.calls.filter(([kind]) => kind === 'stop').length, 1);
});
