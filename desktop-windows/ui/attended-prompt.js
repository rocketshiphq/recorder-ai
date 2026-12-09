const api=window.attendedPrompt;
const platform=document.getElementById('platform');
const status=document.getElementById('status');
const skip=document.getElementById('skip');
const record=document.getElementById('record');
const recordMicrophone=document.getElementById('record-microphone');
let seconds=0;
let microphone;
function render() {
  if(microphone===undefined) {
    status.textContent='Choose recording audio.';
    return;
  }
  const audio=microphone?'Computer sound and microphone':'Computer sound only';
  status.textContent=seconds===0?'Starting recording…':`Recording in ${seconds}s · ${audio}`;
}
api.onInitialize(value=>{
  platform.textContent=value.platform;
  microphone=value.microphone;
  seconds=value.seconds;
  document.getElementById('delivery').hidden=!value.deliverToAttendees;
  record.textContent=microphone===undefined?'Computer sound only':'Record now';
  record.classList.toggle('quiet',microphone===undefined);
  recordMicrophone.hidden=microphone!==undefined;
  render();
  void api.ready();
});
api.onUpdate(value=>{seconds=value;render();});
api.onMicrophoneUnavailable(()=>{
  status.textContent='Microphone unavailable. Check Microphone in Windows Privacy & security settings.';
  (microphone===undefined?recordMicrophone:record).textContent='Try again';
  record.disabled=false;
  recordMicrophone.disabled=false;
  skip.disabled=false;
});
function start(kind) {
  record.disabled=true;
  recordMicrophone.disabled=true;
  skip.disabled=true;
  status.textContent='Starting recording…';
  void api.act(kind);
}
record.addEventListener('click',()=>start('record'));
recordMicrophone.addEventListener('click',()=>start('record-microphone'));
skip.addEventListener('click',()=>void api.act('skip'));
