import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createAttendedRouting} from '../src/attended-routing.mjs';

const url = 'https://meet.google.com/abc-defg-hij';
const start = '2026-01-02T03:04:05Z', end = '2026-01-02T04:04:05Z';
const id = 'a'.repeat(64);
const event = {id, start, end, calendar_id:'primary', join_url:url, status:'awaiting_consent', capture_provider:'desktop',
  desktop_entry_required:true, manual_desktop:true,
  room_key:createHash('sha256').update(id+'\0meet.google.com/abc-defg-hij').digest('hex')};
const meeting = {id:'local', start, end, calendar:{calendar_id:'primary'}, joinURL:url};

function fixture(onWrite = () => {}) {
  const profile = {userID:'test-owner',email:'qa@example.com',calendarConnected:true};
  const feed = {events:[{...event}],cloud_events:[],scope_revision:'rev'};
  const snapshot = {ownerUserID:profile.userID, meetings:[meeting]};
  const writes = [];
  const service = createAttendedRouting({
    org:{meetingServiceURL:'https://calendar.example.com'},
    auth:{getProfile:()=>profile,getIdToken:async()=>profile.userID+'-token'},
    now:()=>Date.parse(start)+1500, settings:()=>({selection:{useAll:true,ids:[]}}), discover:async()=>snapshot,
    fetch:async(endpoint,options)=>{
      const body = options.body && JSON.parse(options.body);
      if (body) {
        writes.push({endpoint,body,authorization:options.headers.Authorization});
        onWrite(body,profile);
      }
      const status = {reserve:'reserved',begin:'begun',release:'released'}[body?.action] ?? body?.state;
      if (!body) assert.equal(endpoint,'https://calendar.example.com/calendar/desktop?local_entry=1&bot_first=1');
      const result = endpoint.includes('?') ? feed : {status};
      return {ok:true,url:endpoint,json:async()=>result};
    }
  });
  return {resolve:()=>service.resolve({url}),profile,feed,snapshot,writes};
}

test('a manual desktop override waits for confirmation and uses one entry claim without advertising readiness',async()=>{
  const {resolve,writes} = fixture();
  const route=await resolve();
  assert.equal(route.meeting,meeting);
  assert.equal(route.requiresConfirmation,true);
  await route.begin(); await route.started(); await route.end({recording:true,stopReason:'call_ended'});
  assert.deepEqual(writes.map(({body})=>body.action??body.state),['reserve','begin','recording','completed']);
  const claimID = writes[0].body.claim_id;
  assert.ok(claimID);
  assert.ok(writes.every(({body})=>(body.claim_id??body.entry_id)===claimID && !('local_first' in body)));
});

test('room claimed during countdown is not recorded on the device',async()=>{
  const {resolve,feed,writes}=fixture();
  const route=await resolve();
  feed.cloud_events.push({...feed.events.pop(),capture_provider:'cloud'});
  await assert.rejects(route.begin());
  assert.equal(writes.length,0);
});

test('standalone route rechecks room assignment before capture',async()=>{
  const {resolve,feed,snapshot}=fixture();
  snapshot.meetings=[]; feed.events=[];
  const route=await resolve();
  assert.equal(route.meeting,null);
  feed.cloud_events=[event];
  await assert.rejects(route.begin());
});

test('unverified occurrence, switched account and remote owner cannot claim',async()=>{
  const {resolve,feed,profile}=fixture();
  const route=await resolve(); profile.userID='other-user';
  await assert.rejects(route.begin());
  profile.userID='test-owner'; feed.events[0].room_key='0'.repeat(64);
  assert.equal(await resolve(),null);
  feed.events[0]={...event,desktop_entry_claimed:true};
  assert.equal(await resolve(),null);
});

test('desktop-only state uses the ordinary state endpoint without a cloud entry identifier',async()=>{
  const {resolve,feed,writes}=fixture();
  feed.desktop_claims=true;
  delete feed.events[0].desktop_entry_required;
  delete feed.events[0].manual_desktop;
  feed.events[0].status='scheduled';
  const route=await resolve();
  await route.begin(); await route.started(); await route.end({recording:true,stopReason:'call_ended'});
  assert.equal(writes[0].endpoint.endsWith('/claim'),true);
  assert.deepEqual(writes.slice(-2).map(({body})=>[body.state,'entry_id' in body]),[['recording',false],['completed',false]]);
});

test('a legacy desktop-first response cannot trigger automatic takeover or readiness',async()=>{
  const {resolve,feed,writes}=fixture();
  delete feed.events[0].manual_desktop;
  for (const legacy of [true,false]) {
    Object.assign(feed.events[0],{status:'scheduled',desktop_local_first:legacy});
    assert.equal(await resolve(),null);
  }
  assert.deepEqual(writes,[]);
});

test('a late reserve or begin retires its exact claim with the original account token',async()=>{
  for (const action of ['reserve','begin']) {
    const {resolve,writes}=fixture((body,profile)=>{
      if (body.action===action) profile.userID='other-owner';
    });
    const route=await resolve();
    await assert.rejects(route.begin());
    await route.release();
    const claimed=writes.filter(({body})=>body.action);
    assert.deepEqual(claimed.map(({body})=>body.action),action==='reserve' ? ['reserve','release'] : ['reserve','begin','release']);
    assert.ok(claimed.every(write=>write.authorization==='Bearer test-owner-token'
      && write.endpoint==='https://calendar.example.com/calendar/desktop/'+id+'/entry'
      && write.body.claim_id===claimed[0].body.claim_id));
  }
});

test('revoking consent while reserving skips begin and releases the reservation',async()=>{
  let permitted=true;
  const {resolve,writes}=fixture(body=>{if(body.action==='reserve') permitted=false;});
  const route=await resolve();
  await assert.rejects(route.begin(()=>permitted));
  await route.release();
  assert.deepEqual(writes.map(({body})=>body.action),['reserve','release']);
});
