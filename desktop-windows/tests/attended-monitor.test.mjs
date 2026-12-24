import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAttendedMonitor } from '../src/attended-monitor.mjs';
import { createAttendedPrompt } from '../src/attended-prompt.mjs';
const a={state:'attended_call',hwnd:'501',pid:42,processStart:'1234',room:'https://meet.google.com/abc-defg-hij'};
function fixture({microphonePreference=false,failure,requiresConfirmation=false}={}) {
  let time=0, context='alice', call=a, visible=false, actions=null, resolved=true;
  const starts=[],updates=[],offers=[],initialSeconds=[],microphoneChoices=[],errors=[];
  const monitor=createAttendedMonitor({now:()=>time,context:()=>context,discover:async()=>call,microphonePreference:()=>microphonePreference,
    resolve:async()=>resolved?{meeting:{id:'qa'},requiresConfirmation}:null,
    start:async(source,route,permitted,microphone)=>{
      if(permitted()) { starts.push(source); microphoneChoices.push(microphone); if (microphone&&failure) throw failure; }
    },
    prompt:{show:async args=>{visible=true;offers.push(args.platform);initialSeconds.push(args.seconds);actions=args;},isVisible:()=>visible,
      update:x=>updates.push(x),close:()=>{visible=false;},microphoneUnavailable:()=>{errors.push('microphone_unavailable');return true;},dispose(){}}});
  return {monitor,starts,offers,initialSeconds,updates,microphoneChoices,errors,tick:async(ms=1000)=>{time+=ms;await monitor.poll();},
    call:value=>{call=value;},context:value=>{context=value;},visible:value=>{visible=value;},
    resolve:value=>{resolved=value;}, skip:()=>actions.onSkip(),record:microphone=>actions.onRecord(microphone)};
}
test('recording alerts require a current attended room in the same account, even if the cloud owns entry',async()=>{
  const f=fixture();
  f.resolve(false);
  await f.tick();
  assert.equal(f.monitor.isAttending(a.room),true);
  assert.equal(f.monitor.isAttending('https://meet.google.com/xyz-abcd-efg'),false);
  f.context('other-owner');
  assert.equal(f.monitor.isAttending(a.room),false);
  f.call({state:'ambiguous_window'});await f.tick();
  assert.equal(f.monitor.isAttending(a.room),false);
  assert.deepEqual(f.offers,[]);
  assert.deepEqual(f.starts,[]);
});
test('manual overrides require a click even with a saved audio preference',async()=>{
  const f=fixture({microphonePreference:true,requiresConfirmation:true});
  for(let i=0;i<8;i++) await f.tick();
  assert.deepEqual(f.starts,[]);
  f.record(false);await new Promise(setImmediate);
  assert.deepEqual(f.starts,[a]);
  assert.deepEqual(f.microphoneChoices,[false]);
});
test('visible countdown reaches zero once, skips missed time, suppresses re-offer',async()=>{
  const f=fixture();await f.tick();
  assert.deepEqual(f.initialSeconds,[5]);
  for(let i=0;i<3;i++) await f.tick();
  assert.equal(f.updates.at(-1),2);await f.tick(15_000);assert.equal(f.updates.at(-1),5);
  for(let i=0;i<4;i++) await f.tick();
  assert.deepEqual(f.starts,[]);await f.tick();await f.tick();
  assert.deepEqual(f.starts,[a]);assert.equal(f.offers.length,1);
});
test('skip suppresses the same room and blocks scheduled local join; another room can start',async()=>{
  const f=fixture();await f.tick();f.skip();await f.tick();
  assert.equal(f.monitor.blocks(a.room),true);assert.equal(f.starts.length,0);
  f.call({...a,room:'https://meet.google.com/xyz-abcd-efg'});await f.tick();
  assert.equal(f.offers.length,2);f.visible(false);f.record();await new Promise(setImmediate);
  assert.equal(f.starts.length,1);
});
test('ambiguous windows, missing permissions, hidden prompt or room change prevent countdown capture',async()=>{
  for(const kind of ['ambiguous','disabled','hidden','changed']) {
    const f=fixture();await f.tick();
    for(let i=0;i<4;i++) await f.tick();
    if(kind==='ambiguous') f.call({state:'ambiguous_window'});
    if(kind==='disabled') f.context(null);
    if(kind==='hidden') f.visible(false);
    if(kind==='changed') f.call({...a,processStart:'4321'});
    await f.tick();assert.equal(f.starts.length,0);
  }
});
test('reset interrupts an in-flight consent or room check',async()=>{
  const f=fixture();await f.tick();f.record();f.monitor.reset();await new Promise(setImmediate);
  assert.equal(f.starts.length,0);
});
test('returning to a skipped room dismisses a different room’s pending prompt',async()=>{
  const f=fixture();await f.tick();f.skip();
  f.call({...a,room:'https://meet.google.com/xyz-abcd-efg'});await f.tick();
  f.call(a);await f.tick();f.record();await new Promise(setImmediate);
  assert.deepEqual(f.starts,[]);assert.equal(f.offers.length,2);
});
test('hiding the countdown during its final source check prevents capture',async()=>{
  let time=0, visible=false, discoveries=0, starts=0, finishDiscovery;
  const discovery=new Promise(resolve=>{finishDiscovery=resolve;});
  const monitor=createAttendedMonitor({now:()=>time,context:()=> 'alice',microphonePreference:()=>false,
    discover:async()=>++discoveries===7 ? discovery : a,
    resolve:async()=>({meeting:{id:'qa'}}),start:async()=>{starts++;},
    prompt:{show:async()=>{visible=true;},isVisible:()=>visible,update(){},close:()=>{visible=false;}}});
  await monitor.poll();
  for(let second=1;second<5;second++) { time+=1000;await monitor.poll(); }
  time+=1000;
  const finalCheck=monitor.poll();
  await new Promise(setImmediate);
  assert.equal(discoveries,7);
  visible=false;
  finishDiscovery(a);
  await finalCheck;
  assert.equal(starts,0);
});

test('saved microphone permission mixes microphone into countdown capture', async()=>{
  const f=fixture({microphonePreference:true});await f.tick();
  for(let second=1;second<=5;second++) await f.tick();
  assert.deepEqual(f.microphoneChoices,[true]);
});

test('without an audio choice the prompt waits for a one-time microphone decision', async()=>{
  const f=fixture({microphonePreference:null});await f.tick();
  for(let second=1;second<=12;second++) await f.tick();
  assert.deepEqual(f.starts,[]);
  f.record(true);await new Promise(setImmediate);
  assert.deepEqual(f.microphoneChoices,[true]);
});

test('a microphone failure remains visible and the countdown never retries without a click', async()=>{
  const f=fixture({microphonePreference:true,failure:Object.assign(Error('Microphone blocked'),{code:'microphone_unavailable'})});
  await f.tick();
  for(let second=1;second<=12;second++) await f.tick();
  assert.deepEqual(f.microphoneChoices,[true]);
  assert.deepEqual(f.errors,['microphone_unavailable']);
  f.record(true);await new Promise(setImmediate);
  assert.deepEqual(f.microphoneChoices,[true,true]);
});

test('only the authenticated attended prompt can opt in to a first-time microphone recording', async()=>{
  let action, window, initialSeconds;
  const choices=[];
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      window=this;
      this.webContents=Object.assign(new EventEmitter(),{
        mainFrame:{},getURL:()=>this.webContents.mainFrame.url,setWindowOpenHandler(){},
        session:{setPermissionCheckHandler(){},setPermissionRequestHandler(){}},
        send:(channel,value)=>{
          if(channel==='reel-attended-prompt:initialize') {
            initialSeconds=value.seconds;
            action(this.sender(),'ready');
          }
        },
      });
    }
    sender() { return {sender:this.webContents,senderFrame:this.webContents.mainFrame}; }
    async loadURL(url) {
      this.webContents.mainFrame.url=url;
      this.webContents.emit('did-finish-load'); this.emit('ready-to-show');
    }
    showInactive() { this.visible=true; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed=true;this.emit('closed'); }
  }
  const prompt=createAttendedPrompt({BrowserWindow,ipcMain:{handle:(_channel,fn)=>{action=fn;},removeHandler(){}},
    origin:'http://127.0.0.1:45123'});
  await prompt.show({platform:'Google Meet',seconds:5,onSkip(){},onRecord:microphone=>choices.push(microphone)});
  assert.equal(initialSeconds,5);
  assert.equal(action({...window.sender(),senderFrame:{url:window.webContents.getURL()}},'record-microphone'),false);
  assert.equal(action(window.sender(),'record-microphone'),true);
  assert.equal(action(window.sender(),'record-microphone'),false);
  await new Promise(setImmediate);
  assert.deepEqual(choices,[true]);
  prompt.dispose();
});
