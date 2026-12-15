const api = window.reelDesktop;
const byId = id => document.getElementById(id);
const escText = value => String(value ?? '');
let snapshot = null;
let saving = false;
let localSettings = null;
let saveTimer = null;
let renderGeneration = 0;
let currentOwner = null;
let pendingSignIn = null;
let pendingJoin = false;
let pendingManualTranscription = null;
let pendingLocalTranscriptionPreference = null;
let microphoneMeetingId = null;
let pendingReminderMeetingID = null;
let pendingLocalCaptureOpen;
let pendingContinuationEventID=null;
let pendingResumeEventID=null;
let pendingContinuationMicrophone=false;
let actionError = null;
let dismissedSaveID = null;
let transcriptOpening = false;
const dismissedRecovery = new Set();
const recoveryText = {
  lobby_denied: 'The cloud note taker was not admitted.',
  lobby_timeout: 'Cloud meeting admission timed out.',
  auth: 'Cloud sign-in prevented the note taker from joining.',
  capture_interrupted: 'Cloud capture stopped before the meeting ended.',
  startup: 'Cloud capture could not start.'
};
const stopReasonText = {
  user_stopped: 'The recording was stopped by its operator.',
  source_lost: 'The recording stopped after losing its audio or video source.',
  call_ended: 'The call ended and recording stopped.',
  scheduled_end: 'Recording stopped at the scheduled meeting end.',
  permission_revoked: 'Recording stopped after permission was revoked.',
  capture_failed: 'The recording could not continue.',
  unknown: 'The recording ended.'
};

function node(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = escText(text);
  return el;
}
function button(label, action, primary = true) {
  const el = node('button', primary ? 'primary' : 'outline', label);
  el.type = 'button'; el.dataset.action = action; return el;
}
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
function showError(message = '') {
  const banner = byId('banner'); banner.textContent = escText(message); banner.classList.toggle('hidden', !message);
}
function calendarReady() { return snapshot?.calendarAvailable ?? snapshot?.profile?.calendarConnected; }
function currentSettings() {
  const s = localSettings ?? snapshot?.settings ?? {};
  return { ...(s.calendarSource==='outlook'?{calendarSource:'outlook'}:{}), autoJoin: s.autoJoin === true, participantConsent: s.participantConsent === true,
    systemAudioConsent: s.systemAudioConsent === true, meetingReminders: s.meetingReminders === true,
    ...(typeof s.automaticMicrophone==='boolean'?{automaticMicrophone:s.automaticMicrophone}:{}),
    localTranscription: s.localTranscription === true, attendedCountdown:s.attendedCountdown!==false, attendedAdHoc:s.attendedAdHoc===true,
    selection: { useAll: s.selection?.useAll === true, ids: Array.isArray(s.selection?.ids) ? [...s.selection.ids] : [] } };
}
function onboarding() {
  byId('setupView').classList.remove('hidden'); byId('dashboard').classList.add('hidden');
  byId('settingsShortcut').classList.add('hidden');
  const profile = snapshot?.profile;
  const step = !profile ? 1 : calendarReady() ? 3 : 2;
  document.querySelectorAll('.steps li').forEach((el, i) => { el.classList.toggle('active', i + 1 === step); el.classList.toggle('done', i + 1 < step); });
  byId('stepEyebrow').textContent = `STEP ${step}`;
  byId('stepTitle').textContent = step === 1 ? 'Sign in with Google' : step === 2 ? 'Connect Google Calendar' : 'Confirm your choices';
  byId('stepDescription').textContent = step === 1 ? 'Use your existing work Google account to keep meetings and recordings tied to you.' : step === 2 ? 'Notetaker AI checks your upcoming meetings so you can choose which calendars to use.' : 'Review the recording permissions below, then save your setup.';
  const content = byId('stepContent'); clear(content);
  if (snapshot?.configured === false) {
    byId('stepTitle').textContent = 'Automatic meetings are not available';
    byId('stepDescription').textContent = 'Automatic meetings are not available in this build yet. Use the browser recorder to record a meeting.';
    return;
  }
  if (step === 1 || step === 2) {
    const start = button(pendingSignIn ? 'Waiting for Google…' : step === 1 ? 'Sign in with Google' : 'Connect Google Calendar', step === 1 ? 'signIn' : 'connectCalendar');
    start.disabled = Boolean(pendingSignIn);
    content.append(node('p', '', 'Sign in with your work Google account in the Chrome profile you use for meetings. If Chrome has multiple profiles, check the account in your meeting window.'), start);
    if (pendingSignIn) {
      const status = node('p', '', pendingSignIn.cancelling ? 'Cancelling…' : 'Complete the Google sign-in in Chrome, then return to Notetaker AI.');
      status.setAttribute('role', 'status');
      content.append(status);
      const cancel = button('Cancel', 'cancelSignIn', false);
      cancel.disabled = pendingSignIn.cancelling;
      content.append(cancel);
    }
  }
  else {
    const settings = currentSettings();
    content.append(consentControls(settings, false));
    const done = button('Save and continue', 'finishSetup');
    done.disabled = !(settings.participantConsent && settings.systemAudioConsent && typeof settings.automaticMicrophone==='boolean');
    content.append(done);
  }
}
function consentControls(settings, dashboard) {
  const wrap = node('div');
  const participant = node('label','setting');
  const pbox = node('input'); pbox.type='checkbox'; pbox.dataset.setting='participantConsent'; pbox.checked=settings.participantConsent;
  const ptext=node('span'); ptext.append(node('strong', '', 'Participant consent')); ptext.append(node('small','','Participants in these calendars have agreed to meeting recording.'));
  participant.append(pbox,ptext); wrap.append(participant);
  const system=node('label','setting');
  const sbox=node('input'); sbox.type='checkbox'; sbox.dataset.setting='systemAudioConsent'; sbox.checked=settings.systemAudioConsent;
  const stext=node('span'); stext.append(node('strong','','Record meeting window video and all computer sound'));
  stext.append(node('small','','Notetaker AI saves the meeting window and all sound playing on this computer. The camera stays off.'));
  system.append(sbox,stext); wrap.append(system);
  if (!settings.localTranscription) wrap.append(node('p','muted',
    'Eligible calendar invitees receive a summary. Verified Google Meet attendees can also receive a private link to the recording.'));
  const audio=node('label','setting automatic-audio');
  const audioText=node('span');
  audioText.append(node('strong','','Automatic meeting audio'),
    node('small','','Include your microphone to record your own voice. Windows controls microphone access.'));
  const audioSelect=node('select');
  audioSelect.dataset.automaticMicrophone='';
  for (const [value,name] of [['','Choose audio'],['true','Computer sound and microphone'],['false','Computer sound only']]) {
    const option=node('option','',name);
    option.value=value; option.disabled=value==='';
    audioSelect.append(option);
  }
  audioSelect.value=typeof settings.automaticMicrophone==='boolean'?String(settings.automaticMicrophone):'';
  audio.append(audioText,audioSelect); wrap.append(audio);
  for (const [key,label,description] of [
    ['attendedCountdown','Record calls I attend','Show a recording prompt when I join a supported meeting in Chrome or Edge. I can skip each recording.'],
    ['attendedAdHoc','Include calls outside my calendar','I have permission to record these calls too.']
  ]) {
    const row=node('label','setting'), box=node('input'), text=node('span');
    box.type='checkbox';box.dataset.setting=key;box.checked=settings[key];
    box.disabled=!settings.participantConsent || !settings.systemAudioConsent || (key==='attendedAdHoc' && !settings.attendedCountdown);
    text.append(node('strong','',label),node('small','',description));
    row.append(box,text);wrap.append(row);
  }
  const local=node('label','setting');const localBox=node('input');localBox.type='checkbox';localBox.dataset.setting='localTranscription';localBox.checked=settings.localTranscription;
  const localText=node('span');localText.append(node('strong','','Transcribe recordings locally with Whisper'));
  localText.append(node('small','','Automatically transcribe new meetings and window recordings on this computer. Short notes are pulled from the transcript and the recording title is preserved. First use downloads about 1.1 GB. The cached model works offline. Notetaker AI never falls back to cloud transcription.'));
  local.append(localBox,localText);wrap.append(local);
  if (dashboard) {
    const divider=node('div','divider'); wrap.append(divider);
    const label=node('p','calendar-heading','Calendars'); wrap.append(label);
    const group=node('div','calendar-options');
    const all=calendarCheckbox('All calendars', settings.selection.useAll, 'useAll'); group.append(all);
    const selected=new Set(settings.selection.ids);
    for (const cal of (snapshot?.calendars ?? [])) group.append(calendarCheckbox(cal.title || cal.id, selected.has(cal.id), cal.id));
    wrap.append(group);
    const enabled=calendarReady() && settings.participantConsent && settings.systemAudioConsent;
    const auto=node('label','setting'); const box=node('input'); box.type='checkbox'; box.dataset.setting='autoJoin'; box.checked=settings.autoJoin; box.disabled=!enabled;
    const text=node('span'); text.append(node('strong','','Automatically join and record eligible meetings'));
    text.append(node('small','',!enabled?'Connect your calendar and confirm both permissions to enable auto-join.'
      :typeof settings.automaticMicrophone!=='boolean'?'Choose automatic meeting audio before Notetaker AI joins meetings.'
      :'Notetaker AI joins selected upcoming meetings and starts local capture.'));
    auto.append(box,text); wrap.append(auto);
    const reminder=node('label','setting'); const reminderBox=node('input'); reminderBox.type='checkbox';
    reminderBox.dataset.setting='meetingReminders'; reminderBox.checked=settings.meetingReminders;
    const reminderText=node('span'); reminderText.append(node('strong','','Prompt when a calendar meeting starts'));
    reminderText.append(node('small','','Windows schedules a local notification even when Notetaker AI Companion is closed. Notetaker AI will not join or record from this reminder.'));
    reminder.append(reminderBox,reminderText); wrap.append(reminder);
    if(snapshot?.meetingReminderError) wrap.append(node('p','muted',snapshot.meetingReminderError));
    if (snapshot?.startup) {
      wrap.append(node('div','divider'), node('p','calendar-heading','Start at Windows sign-in'));
      if (snapshot.startup.mode === 'windows-settings') {
        wrap.append(node('p','muted','Turn Notetaker AI Companion on or off in Windows Startup Apps. Windows shows the current setting.'));
        const button=node('button','outline','Open Windows Startup Apps');
        button.type='button'; button.dataset.action='openStartupSettings'; wrap.append(button);
      } else if (snapshot.startup.mode === 'portable') {
        const enabled=snapshot.startup.enabled===true;
        wrap.append(node('p','muted',enabled?'Notetaker AI Companion opens when you sign in to Windows.':'Notetaker AI Companion opens when you launch it.'));
        const button=node('button','outline',enabled?'Turn off start at sign-in':'Turn on start at sign-in');
        button.type='button'; button.dataset.action='setCompanionStartup';
        button.dataset.enabled=String(!enabled); wrap.append(button);
      }
    }
  }
  return wrap;
}
function calendarCheckbox(label, checked, value) {
  const row=node('label','calendar-option'); const input=node('input'); input.type='checkbox'; input.checked=checked; input.dataset.calendar=value;
  row.append(input,node('span','',label)); return row;
}
function renderDashboard() {
  byId('setupView').classList.add('hidden'); byId('dashboard').classList.remove('hidden'); byId('settingsShortcut').classList.remove('hidden');
  byId('welcome').textContent = snapshot.profile?.displayName ? `Signed in as ${snapshot.profile.displayName}.` : snapshot.profile?.email ?? '';
  const settings=byId('settingsContent'); clear(settings); settings.append(consentControls(currentSettings(),true));
  const phase=snapshot.status?.phase ?? 'idle'; byId('statusTitle').textContent=phaseLabel(phase);
  byId('statusMessage').textContent=snapshot.status?.message ?? (calendarReady()?'Notetaker AI is checking your calendar.':'Connect a calendar to see upcoming meetings.');
  byId('cancelJoinButton').classList.toggle('hidden', phase !== 'joining');
  byId('stopButton').classList.toggle('hidden',phase!=='capturing');
  byId('stopButton').disabled = phase !== 'capturing';
  byId('stopButton').textContent = phase === 'saving' ? 'Saving recording…' : 'Stop and save recording';
  renderMeetings();
}
function renderManualWindowCapture(signedIn) {
  const capture=snapshot?.manualCapture ?? {phase:'idle'}, select=byId('captureWindowSelect');
  const continuation=(snapshot?.resumeCandidates??[]).find(item=>item.eventID===pendingContinuationEventID);
  const resuming=Boolean(pendingResumeEventID);
  byId('manualWindowTitle').textContent=resuming?'Resume this local meeting note':continuation?'Continue recording locally':'Record a window';
  byId('manualWindowDisclosure').textContent=resuming||continuation
    ? 'Choose the meeting window that is already joined on this PC. Reel records only the window you select and its computer sound. It will not open or join a meeting, add a participant, or send another admission request. The app cannot identify a meeting from a window title, so review the preview before recording.'
    : 'Choose an open app window. Its video and computer audio are saved on this device.'
      + (snapshot?.settings?.localTranscription === true ? ' Transcription and a short summary run on this device after saving.' : ' You can choose transcription after saving.');
  byId('captureWindowConsentText').textContent=resuming||continuation
    ? 'Participants agreed to local recording, and I selected the window showing the meeting already joined on this PC.'
    : 'I have permission to record content shown in this window.';
  const choices=capture.sources ?? [], previous=select.value;
  byId('manualWindowCapture').classList.toggle('hidden',!signedIn);
  clear(select);
  const placeholder=node('option','','Choose an open window'); placeholder.value=''; select.append(placeholder);
  for(const source of choices) { const option=node('option','',source.title); option.value=source.id; select.append(option); }
  if(choices.some(source=>source.id===previous)) select.value=previous;
  const preview=byId('captureWindowPreview'), selected=choices.find(source=>source.id===select.value);
  if(signedIn && selected?.preview) { preview.src=selected.preview; preview.classList.remove('hidden'); }
  else { preview.src=''; preview.classList.add('hidden'); }
  const busy=['starting','capturing','paused','saving'].includes(capture.phase);
  const preferenceVisible = signedIn && !calendarReady();
  const preference = byId('captureLocalTranscription');
  byId('captureLocalTranscriptionSetting').classList.toggle('hidden', !preferenceVisible);
  preference.checked = pendingLocalTranscriptionPreference?.enabled ?? (snapshot?.settings?.localTranscription === true);
  preference.disabled = !preferenceVisible || busy || Boolean(pendingLocalTranscriptionPreference);
  byId('refreshCaptureWindows').disabled=!signedIn || busy;
  select.disabled=!signedIn || busy || !choices.length;
  byId('captureWindowMicrophone').disabled=!signedIn || busy;
  byId('captureWindowHighlightClicks').disabled=!signedIn || busy;
  byId('pauseWindowRecording').classList.toggle('hidden',capture.phase!=='capturing');
  const draw=byId('setWindowDrawing');
  draw.classList.toggle('hidden',capture.phase!=='capturing' || typeof capture.drawing!=='boolean');
  draw.setAttribute('aria-pressed',String(capture.drawing===true));
  draw.textContent=capture.drawing ? 'Turn drawing off' : 'Draw';
  byId('resumeWindowRecording').classList.toggle('hidden',capture.phase!=='paused');
  byId('captureWindowConsent').disabled=!signedIn || busy;
  byId('startWindowRecording').classList.toggle('hidden',['capturing','paused','saving'].includes(capture.phase));
  byId('startWindowRecording').disabled=!signedIn || busy || Boolean(pendingLocalTranscriptionPreference) || !select.value || !byId('captureWindowConsent').checked;
  byId('startWindowRecording').textContent=resuming?'Add a take to this note':continuation?'Continue on this PC':'Start recording';
  byId('restartWindowRecording').classList.toggle('hidden',capture.canRestart !== true);
  byId('stopWindowRecording').classList.toggle('hidden',!['starting','capturing','paused','saving'].includes(capture.phase));
  byId('stopWindowRecording').disabled=!['starting','capturing','paused'].includes(capture.phase);
  byId('manualCaptureStatus').textContent=capture.phase==='capturing' ? (capture.drawing
    ? 'Switch to the recorded window to draw. Select Done or press Esc to turn drawing off.' : `Recording “${capture.title}” locally.`)
    : capture.phase==='paused' ? 'Recording paused.'
    : capture.phase==='starting' ? 'Starting the selected window capture…'
    : capture.phase==='saving' ? 'Saving the recording…'
    : capture.phase==='completed' ? 'Window recording saved locally.'
    : capture.phase==='cancelled' ? 'Window recording cancelled.'

    : capture.message ?? (choices.length ? `${choices.length} open windows available.` : 'Refresh windows to choose a source.');
}
function openLocalCapturePanel(eventID=null,mode='record') {
  if(!snapshot) { pendingLocalCaptureOpen={eventID:eventID??null,mode}; return; }
  const owner=snapshot.profile?.userID;
  if(!owner) { showError('Sign in to choose a local recording window.'); return; }
  if(eventID) {
    const candidate=(snapshot.resumeCandidates??[]).find(item=>item.eventID===eventID);
    if(!candidate) { showError('This meeting is no longer available for local recording. Refresh the current calendar and try again.'); return; }
    if(mode==='resume'&&!candidate.recording?.id) { showError('No saved local note matches this current meeting on this PC.'); return; }
    if(mode!=='resume'&&!['lobby_denied','lobby_timeout'].includes(candidate.failureCategory)) {
      showError('This meeting cannot start a linked local segment. Refresh the current calendar and try again.'); return;
    }
    pendingResumeEventID=mode==='resume'?eventID:null;
    pendingContinuationEventID=mode==='resume'?null:eventID;
    pendingContinuationMicrophone=document.querySelector('[data-continue-microphone="'+eventID+'"]')?.checked===true;
    byId('captureWindowConsent').checked=mode==='resume'
      ? document.querySelector('[data-resume-consent="'+eventID+'"]')?.checked===true
      : document.querySelector('[data-continue-consent="'+eventID+'"]')?.checked===true;
    byId('captureWindowMicrophone').checked=pendingContinuationMicrophone;
    byId('manualWindowCapture').scrollIntoView({behavior:'smooth',block:'center'});
    byId('captureWindowSelect').focus();
    void perform('listCaptureWindows',{expectedOwnerUserID:owner});
    return;
  }
  byId('manualWindowCapture').scrollIntoView({behavior:'smooth',block:'center'});
  byId('captureWindowSelect').focus();
  void perform('listCaptureWindows',{expectedOwnerUserID:owner});
}
function phaseLabel(phase) { return ({capturing:'Recording your meeting',cancelled:'Meeting join cancelled',saving:'Saving your recording',close_required:'Close the meeting window manually to continue',completed:'Recording saved',joining:'Joining a meeting',scheduled:'Ready for your next meeting',calendar_unavailable:'Calendar needs attention',save_failed:'Could not save recording',failed:'Meeting could not start',retry_wait:'Retrying meeting connection',idle:'Waiting for your next meeting'})[phase] ?? 'Notetaker AI status'; }
function formatDate(value) { const d=new Date(value); return Number.isNaN(d.getTime())?escText(value):new Intl.DateTimeFormat(undefined,{weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit'}).format(d); }
function joinBusy() {
  return pendingJoin || saving || ['joining', 'capturing', 'saving', 'close_required', 'retry_wait'].includes(snapshot?.status?.phase);
}
function renderMeetings() {
  const list=byId('meetingsList'); clear(list); const meetings=snapshot.meetings ?? [];
  if (!meetings.length) { list.append(node('p','empty','No upcoming meetings found.')); return; }
  const busy = joinBusy();
  for (const meeting of meetings) {
    const resume=(snapshot.resumeCandidates??[]).find(item=>item.meetingID===meeting.id);
    const failure=(snapshot.recoveryFailures??[]).find(item=>item.meetingID===meeting.id
      && recoveryText[item.failureCategory] && Date.now()-Date.parse(item.failedAt)<=15*60*1000
      && Date.parse(item.failedAt)<=Date.now()+60_000);
    const failureKey=failure?`${meeting.id}:${failure.failedAt}`:null;
    const outcome=(snapshot.terminalOutcomes??[]).find(item=>item.meetingID===meeting.id&&stopReasonText[item.stopReason]);
    const row = node('div', 'meeting-row');
    if(resume?.eventID) row.dataset.recoveryEventId=resume.eventID;
    else if(failure?.eventID) row.dataset.recoveryEventId=failure.eventID;
    const details = node('div');
    details.append(node('div', 'meeting-name', meeting.title || 'Untitled meeting'),
      node('div', 'meeting-meta', meeting.platform || 'Meeting'));
    if(failure && !dismissedRecovery.has(failureKey)) {
      details.append(node('div','meeting-meta',`${recoveryText[failure.failureCategory]} ${['lobby_denied','lobby_timeout'].includes(failure.failureCategory)
        ? 'Continue with a locally recorded segment on this PC.' : 'You can record the meeting window locally on this PC.'}`));
    } else if(outcome) details.append(node('div','meeting-meta',stopReasonText[outcome.stopReason]));
    if(resume?.recording) {
      const count=(resume.recording.takes?.length??1);
      details.append(node('div','meeting-meta',`Saved local note on this PC · ${count} ${count===1?'take':'takes'}.`));
    }
    const actions = node('div', 'meeting-actions');
    actions.append(node('div', 'meeting-time', formatDate(meeting.start)));
    if(!failure&&!resume) {
      const join = button('Join & record', 'joinMeeting', false);
      join.dataset.meetingId = meeting.id;
      join.disabled = busy;
      join.setAttribute('aria-label', `Join & record ${meeting.title || 'meeting'}`);
      const micLabel = node('label', 'setting');
      const mic = node('input');
      mic.type = 'checkbox';
      mic.dataset.microphoneMeetingId = meeting.id;
      mic.checked = microphoneMeetingId === meeting.id;
      mic.disabled = busy;
      mic.setAttribute('aria-label', `Include my microphone for ${meeting.title || 'this meeting'}`);
      micLabel.append(mic, node('span', '', 'Include my microphone'));
      actions.append(micLabel, join);
    }
    if(resume?.recording) {
      const consent=node('label','setting');
      const confirmed=node('input'); confirmed.type='checkbox'; confirmed.dataset.resumeConsent=resume.eventID;
      consent.append(confirmed,node('span','','Participants agree to continue local recording on this PC.'));
      const proceed=button('Resume local note on this PC','resumeLocalNote',false);
      proceed.dataset.meetingId=meeting.id; proceed.dataset.eventId=resume.eventID;
      proceed.disabled=busy; actions.append(consent,proceed);
    } else if(resume&&['lobby_denied','lobby_timeout'].includes(resume.failureCategory)) {
      {
        const consent=node('label','setting');
        const confirmed=node('input'); confirmed.type='checkbox'; confirmed.dataset.continueConsent=resume.eventID;
        consent.append(confirmed,node('span','','Participants agree to local recording on this PC.'));
        const microphone=node('label','setting'); const includeMic=node('input'); includeMic.type='checkbox';
        includeMic.dataset.continueMicrophone=resume.eventID;
        microphone.append(includeMic,node('span','','Include my microphone'));
        const proceed=button('Continue recording on this PC','continueCloudFailure',false);
        proceed.dataset.meetingId=meeting.id; proceed.dataset.eventId=resume.eventID;
        proceed.setAttribute('aria-label',`Continue recording ${meeting.title || 'this meeting'} on this PC`);
        actions.append(consent,microphone,proceed);
      }
    } else if(failure && failureKey && !dismissedRecovery.has(failureKey)) {
      const recover=button('Choose window for local recording','openLocalCapture',false);
      recover.dataset.meetingId=meeting.id; recover.dataset.eventId=failure.eventID ?? '';
      recover.setAttribute('aria-label',`Choose a window to record ${meeting.title || 'this meeting'} locally`);
      actions.append(recover);
    }
    row.append(details, actions);
    list.append(row);
  }
  focusReminderMeeting();
}
function focusReminderMeeting(id = pendingReminderMeetingID) {
  if(typeof id==='string' && id) pendingReminderMeetingID=id;
  if(!pendingReminderMeetingID) return;
  const target=[...document.querySelectorAll('[data-meeting-id]')].find(element=>element.dataset.meetingId===pendingReminderMeetingID);
  if(target) { pendingReminderMeetingID=null; target.scrollIntoView({behavior:'smooth',block:'center'}); target.focus(); }
}
function renderRecordings() {
  const list=byId('recordingsList'); clear(list); const recordings=(snapshot.recordings ?? []);
  if (!recordings.length) { list.append(node('p','empty','Your saved recordings will appear here.')); return; }
  for (const recording of recordings) { const row=node('div','recording-row'); const left=node('div'); left.append(node('div','recording-name',recording.title || 'Recording'));
    const recordedSeconds=recording.takes?.length>1?recording.takes.reduce((total,take)=>total+(Number.isFinite(take.durationSeconds)?take.durationSeconds:0),0):recording.durationSeconds;
    const duration=Number.isFinite(recordedSeconds)?`${Math.floor(recordedSeconds/60)} min recorded${recording.takes?.length>1?` across ${recording.takes.length} takes`:''}`:'';
    left.append(node('div','recording-meta',[formatDate(recording.createdAt),duration].filter(Boolean).join(' · ')));
    const play=node('button','',recording.takes?.length>1?'Play first take':'Play recording');
    play.type='button'; play.dataset.action='playRecording'; play.dataset.recordingId=recording.id; left.append(play);
    for(const [index,take] of (recording.takes??[]).slice(1).entries()) {
      const gapSeconds=Number.isFinite(take.gapBeforeSeconds)?take.gapBeforeSeconds:0;
      const gapText=gapSeconds>=60?`${Math.round(gapSeconds/60)} min gap before this take`
        :gapSeconds>0?`${Math.max(1,Math.round(gapSeconds))} sec gap before this take`:'';
      const takeRow=node('div','recording-meta',`Take ${index+2}${gapText?` · ${gapText}`:''} · audio and video saved separately`);
      const playTake=node('button','','Play this take'); playTake.type='button'; playTake.dataset.action='playRecording';
      playTake.dataset.recordingId=recording.id; playTake.dataset.takeId=take.id;
      takeRow.append(playTake); left.append(takeRow);
    }
    if((recording.takes?.length??1)>1) {
      const gapNote=node('div','recording-meta','The gap is shown on the note timeline; no audio is stored for that time.');
      left.append(gapNote);
    }
    const reveal=node('button','','Show in Explorer');
    reveal.type='button'; reveal.dataset.action='revealRecording'; reveal.dataset.recordingId=recording.id; left.append(reveal);
    const multiTake=(recording.takes?.length??0)>1;
    const exportParts=multiTake?recording.takes:[{id:recording.id,durationSeconds:recording.durationSeconds}];
    for(const [partIndex,part] of exportParts.entries()) {
      const takeNumber=partIndex+1,partDuration=part.durationSeconds;
      const trimControls=node('div','trim-export-controls');
      const partLabel=multiTake?`Take ${takeNumber}`:'recording';
      const startLabel=node('label','trim-export-setting','Start (seconds)');
      const start=node('input'); start.type='number'; start.min='0'; start.max=String(partDuration); start.step='0.001'; start.value='0'; start.setAttribute('aria-label',`Trim start for ${recording.title || 'recording'}, ${partLabel}`); startLabel.append(start);
      const endLabel=node('label','trim-export-setting','End (seconds)');
      const end=node('input'); end.type='number'; end.min='0'; end.max=String(partDuration); end.step='0.001'; end.value=String(partDuration); end.setAttribute('aria-label',`Trim end for ${recording.title || 'recording'}, ${partLabel}`); endLabel.append(end);
      const trim=node('button','',multiTake?`Trim & export Take ${takeNumber}…`:'Trim & export…'); trim.type='button';
      trim.addEventListener('click',()=>{
        start.value=start.value.trim(); end.value=end.value.trim();
        if(!start.value || !end.value || !start.checkValidity() || !end.checkValidity()) { start.reportValidity(); end.reportValidity(); return; }
        trim.disabled=true;
        void perform('exportTrimmedCopy',{id:recording.id,expectedOwnerUserID:snapshot.profile?.userID,start:Number(start.value),end:Number(end.value),
          ...(multiTake?{takeID:part.id}:{})})
          .finally(()=>{ trim.disabled=false; });
      });
      trimControls.append(node('div','recording-meta',multiTake
        ? `Exports only Take ${takeNumber} as “${recording.title || 'Recording'} - Take ${takeNumber}”. The original note stays unchanged.`
        : 'Exports a separate MP4. The original stays unchanged.'),startLabel,endLabel,trim); left.append(trimControls);
    }
    if(recording.manualRecording && (recording.processing?.phase === 'failed'
      || (recording.processing?.phase === 'pending' && !recording.processing.transcriptionMode))) {
      const transcribe=node('button','',recording.processing?.phase==='failed'?'Retry transcription':'Transcribe recording…');
      transcribe.type='button'; transcribe.dataset.action='transcribeManualRecording'; transcribe.dataset.recordingId=recording.id; left.append(transcribe);
    }
    for (const copy of recording.attendeeCopies ?? []) {
      const labels = {
        pending:'Attendee copies are checked after the meeting.',
        failed:'Attendee delivery is pending. Notetaker will retry.',
        delivered:`Recording shared with ${copy.deliveredCount} verified attendees.`,
        partially_delivered:`Recording shared with ${copy.deliveredCount} verified attendees. Some could not be verified or granted access.`,
        no_verified_attendees:'The recording stayed local because no attendees could be verified.',
        attendance_unavailable:'The recording stayed local because attendance data was unavailable.',
        unsupported:'The recording stayed local because attendance copies are unavailable for this meeting.'
      };
      if (labels[copy.status]) {
        const label = multiTake ? `Take ${copy.takeNumber} · ${labels[copy.status]}` : labels[copy.status];
        left.append(node('div','recording-meta',label));
      }
    }
    if(recording.processing) {
      if(recording.processing.transcriptReady) {
        const openTranscript=node('button','','Open transcript');
        openTranscript.type='button'; openTranscript.dataset.action='openTranscript'; openTranscript.dataset.recordingId=recording.id; left.append(openTranscript);
        const transcript=node('button','','Copy transcript');
        transcript.type='button'; transcript.dataset.action='copyTranscript'; transcript.dataset.recordingId=recording.id; left.append(transcript);
        if(recording.processing.localOnly===true) {
          const summarize=node('button','',recording.processing.localSummary?.source==='on-device-ai'?'Regenerate on-device AI summary…':'Generate on-device AI summary…');
          summarize.type='button';summarize.dataset.action='generateLocalSummary';summarize.dataset.recordingId=recording.id;
          left.append(summarize);
        }
      }
      const labels=recording.manualRecording
        ? {pending:recording.processing.transcriptionMode==='local'?'Queued for local transcription':'Saved on this computer. Transcribe when ready.',
          transcribing:recording.processing.transcriptionMode==='local'?'Transcribing locally…':'Transcribing…',
          completed:recording.processing.localSummary?.summary?'Transcript and summary saved':'Transcript saved',failed:'Transcription failed'}
        : {pending:'Waiting to process',transcribing:recording.processing.transcriptionMode==='local'?'Transcribing locally':'Transcribing',summarizing:'Creating notes',delivering:'Delivering notes',completed:recording.processing.localOnly?(recording.processing.localSummary?'Transcript and local extractive notes saved on this computer. No cloud summary or delivery.':'Transcript saved on this computer. No cloud summary or delivery.'):'Notes delivered',failed:'Processing failed'};
      left.append(node('div','recording-meta', recording.processing.noSpeech ? 'No speech detected' : (labels[recording.processing.phase] ?? 'Processing')));
      const localSummary=recording.processing.localSummary;
      if(localSummary) {
        const details=node('details','local-extractive-summary');
        if (recording.manualRecording) details.open = true;
        details.append(node('summary','',localSummary.source==='on-device-ai'?'On-device AI summary':'Summary'));
        if(localSummary.suggestedTitle) details.append(node('div','recording-meta',`Suggested title · ${localSummary.suggestedTitle}`));
        if(localSummary.summary) details.append(node('p','recording-summary',localSummary.summary));
        if(localSummary.chapters?.length) {
          const chapterList=node('ol','recording-chapters');
          for(const chapter of localSummary.chapters) {
            const start=Number.isFinite(chapter.start)?Math.max(0,chapter.start):0;
            const timestamp=`${Math.floor(start/60)}:${String(Math.floor(start%60)).padStart(2,'0')}`;
            chapterList.append(node('li','',`${timestamp} ${chapter.title}`));
          }
          details.append(chapterList);
        }
        left.append(details);
      }
      if(recording.processing.error) left.append(node('div','recording-meta',recording.processing.error));
      if(recording.processing.phase==='failed' && !recording.manualRecording) { const button=node('button','','Retry notes'); button.type='button'; button.addEventListener('click',()=>void perform('retryProcessing',{id:recording.id,expectedOwnerUserID:snapshot.profile.userID})); left.append(button); }
      const sharing=recording.shareStatus;
      const accessUpdatePending=recording.shareAccess?.updatePending===true;
      const shareButton=node('button','',multiTake?'Export each take to share':recording.sharing?'Sharing…':accessUpdatePending?'Link update pending':sharing==='uploaded'?'Copy share link':sharing?.failed||sharing==='uploading'?(recording.shareIncludesTranscript?'Retry sharing video and transcript':'Retry sharing'):'Share recording');
      shareButton.type='button'; shareButton.disabled=multiTake||recording.sharing===true||accessUpdatePending; shareButton.dataset.action='shareRecording'; shareButton.dataset.recordingId=recording.id;
      const initialShare = !sharing;
      let sharePassword = null, shareExpiry = null, updateButton = null;
      if(multiTake) {
        left.append(node('div','recording-meta','Sharing is disabled for multi-take notes because sharing supports one video. Existing share links still contain only the earlier upload. Export the labeled takes above to share them separately.'));
      } else if (initialShare) {
        const passwordLabel = node('label', 'recording-share-setting', 'Password (optional; at least 12 characters)');
        sharePassword = node('input'); sharePassword.type = 'password'; sharePassword.autocomplete = 'off';
        sharePassword.maxLength = 1024; sharePassword.minLength = 12; sharePassword.dataset.sharePassword = recording.id;
        passwordLabel.append(sharePassword);
        const expiryLabel = node('label', 'recording-share-setting', 'Link expires');
        shareExpiry = node('select'); shareExpiry.dataset.shareExpiry = recording.id;
        for (const [value, label] of [['never', 'Never'], ['hour', 'In 1 hour'], ['day', 'In 1 day'], ['week', 'In 1 week'], ['month', 'In 30 days']]) {
          const option = node('option', '', label); option.value = value; shareExpiry.append(option);
        }
        expiryLabel.append(shareExpiry);
        left.append(passwordLabel, expiryLabel);
      } else if (sharing === 'uploaded' || recording.shareAccess?.updatePending) {
        const access=recording.shareAccess ?? {};
        left.append(node('div','recording-meta',`${access.passwordProtected?'Password protected':'No password'} · ${access.expiresAt?`expires ${new Date(access.expiresAt).toLocaleString()}`:'never expires'}`));
        if(access.updatePending) left.append(node('div','recording-meta','The previous link may remain accessible until this update succeeds. Retry to finish applying the new settings.'));
        const passwordLabel=node('label','recording-share-setting','New password (leave blank to keep current; at least 12 characters)');
        sharePassword=node('input');sharePassword.type='password';sharePassword.autocomplete='new-password';sharePassword.maxLength=1024;
        sharePassword.minLength=12;sharePassword.dataset.sharePassword=recording.id;passwordLabel.append(sharePassword);
        const removeLabel=node('label','recording-share-setting','Remove password');
        const removePassword=node('input');removePassword.type='checkbox';removePassword.dataset.removeSharePassword=recording.id;removeLabel.append(removePassword);
        const expiryLabel=node('label','recording-share-setting','Link expiry');
        shareExpiry=node('select');shareExpiry.dataset.shareExpiry=recording.id;
        for(const [value,label] of [['keep','Keep current'],['never','Never'],['hour','In 1 hour'],['day','In 1 day'],['week','In 1 week'],['month','In 30 days']]) {
          const option=node('option','',label);option.value=value;shareExpiry.append(option);
        }
        expiryLabel.append(shareExpiry);
        left.append(passwordLabel,removeLabel,expiryLabel);
        updateButton=node('button','',recording.sharing?'Updating link…':access.updatePending?'Retry link settings update':'Update link settings');
        updateButton.type='button';updateButton.disabled=recording.sharing===true;updateButton.dataset.action='updateMeetingShareAccess';
        updateButton.dataset.recordingId=recording.id;updateButton.sharePasswordInput=sharePassword;
        updateButton.shareExpiryInput=shareExpiry;updateButton.removePasswordInput=removePassword;
      }
      shareButton.sharePasswordInput = initialShare ? sharePassword : null;
      shareButton.shareExpiryInput = initialShare ? shareExpiry : null;
      left.append(shareButton);
      if(updateButton) left.append(updateButton);
      if (!multiTake&&recording.processing.transcriptReady && !sharing) {
        const withTranscript = node('button', '', 'Share video and transcript');
        withTranscript.type = 'button';
        withTranscript.disabled = shareButton.disabled;
        withTranscript.dataset.action = 'shareRecording';
        withTranscript.dataset.recordingId = recording.id;
        withTranscript.dataset.includeTranscript = 'true';
        withTranscript.sharePasswordInput = sharePassword; withTranscript.shareExpiryInput = shareExpiry;
        left.append(withTranscript);
      }
      if(sharing?.failed) left.append(node('div','recording-meta','Sharing failed. Select Retry sharing to try again.'));
    }
    if (recording.localOperation) left.append(node('div','recording-meta',recording.localOperation==='deleting'?'Deleting local copy…':'Saving title…'));
    const rename=node('button','','Rename'); rename.type='button'; rename.dataset.action='renameRecording'; rename.dataset.recordingId=recording.id;
    rename.disabled=recording.localOperation==='deleting'; left.append(rename);
    const remove=node('button','','Delete local copy'); remove.type='button'; remove.dataset.action='deleteRecording'; remove.dataset.recordingId=recording.id;
    remove.disabled=recording.localOperation==='deleting'; left.append(remove);
    row.append(left); list.append(row); }
}
function render() {
  showError(actionError ?? snapshot?.error ?? '');
  if (snapshot?.configured === false && !snapshot.profile) { snapshot.profile=null; }
  const settings=snapshot?.settings;
  const consented=settings?.participantConsent === true && settings?.systemAudioConsent === true;
  const signedIn = snapshot?.configured !== false && Boolean(snapshot?.profile?.userID);
  const dashboard = signedIn && calendarReady() && consented;
  const phase = snapshot?.status?.phase;
  const savedID = signedIn && snapshot?.savedRecordingID;
  const showSaved = Boolean(savedID && savedID !== dismissedSaveID);
  byId('recordingSaved').classList.toggle('hidden', !showSaved);
  const savedTitle = byId('recordingSavedTitle'), savedMessage = byId('recordingSavedMessage');
  const title = showSaved ? 'Recording saved' : '';
  const message = showSaved ? 'Nice work getting that down.' : '';
  if (savedTitle.textContent !== title) savedTitle.textContent = title;
  if (savedMessage.textContent !== message) savedMessage.textContent = message;
  byId('manualMeeting').classList.toggle('hidden', !signedIn);
  byId('joinMeetingLink').disabled = joinBusy();
  byId('manualMeetingStatus').classList.toggle('hidden', !signedIn || dashboard || !phase || phase === 'idle');
  byId('manualMeetingMessage').textContent = snapshot?.status?.message ?? '';
  byId('manualCancel').classList.toggle('hidden', phase !== 'joining');
  byId('manualStop').classList.toggle('hidden', phase !== 'capturing');
  renderManualWindowCapture(signedIn);
  if (dashboard) renderDashboard(); else onboarding();
  const source=byId('switchCalendarSource');
  const outlook=snapshot?.settings?.calendarSource==='outlook';
  source.textContent=outlook?'Use Google Calendar':'Use work calendar from classic Outlook';
  source.classList.toggle('hidden',!signedIn || !snapshot?.outlookAvailable);
  const showRecordings = signedIn && (dashboard || snapshot.recordings?.length > 0);
  byId('recordingsCard').classList.toggle('hidden', !showRecordings);
  if (showRecordings) renderRecordings();
  else clear(byId('recordingsList'));
  byId('accountRow').classList.toggle('hidden', !signedIn);
  byId('accountLabel').textContent = snapshot?.profile?.email ?? '';
  byId('disconnectCalendarButton').classList.toggle('hidden', outlook || !snapshot?.profile?.calendarConnected);
}
function applySnapshot(next, expectedGeneration = null) {
  if (!next || (expectedGeneration !== null && expectedGeneration !== renderGeneration)) return;
  const owner=next.profile?.userID ?? null;
  if (owner !== currentOwner || (snapshot?.profile?.calendarConnected === true && next.profile?.calendarConnected !== true)) {
    if(owner!==currentOwner) dismissedRecovery.clear();
    byId('captureWindowConsent').checked=false;
    byId('captureWindowMicrophone').checked=false;
    const transcriptDialog=byId('transcriptDialog');
    if (transcriptDialog.open) transcriptDialog.close();
    clearTimeout(saveTimer); saveTimer=null; saving=false; localSettings=null; renderGeneration++;
    pendingSignIn=null;
    pendingLocalTranscriptionPreference=null;
    pendingJoin=false;
    microphoneMeetingId=null;
    pendingReminderMeetingID=null;
    clearMeetingLink();
    actionError=null;
    currentOwner=owner;
  }
  if (next.savedRecordingID && next.savedRecordingID === snapshot?.savedRecordingID
      && [next.manualCapture?.phase, next.status?.phase].some(phase => ['starting','capturing'].includes(phase))) {
    dismissedSaveID = next.savedRecordingID;
  }
  snapshot=next;
  if(['starting','capturing','paused','saving','completed'].includes(next.manualCapture?.phase)) {
    pendingContinuationEventID=null;pendingResumeEventID=null;
  }
  render();
  if(pendingLocalCaptureOpen!==undefined) { const request=pendingLocalCaptureOpen;pendingLocalCaptureOpen=undefined;openLocalCapturePanel(request.eventID,request.mode); }
}
async function perform(name,payload) {
  if (snapshot?.configured === false && ['signIn','connectCalendar','cancelSignIn','signOut','disconnectCalendar','saveSettings'].includes(name)) return;
  const isSignIn = name === 'signIn' || name === 'connectCalendar';
  if (isSignIn && pendingSignIn) return;
  const signIn = isSignIn ? { cancelling: false } : null;
  const cancellingSignIn = name === 'cancelSignIn' ? pendingSignIn : null;
  if (signIn) { pendingSignIn=signIn; render(); }
  if (name === 'cancelSignIn' && pendingSignIn) {
    if (pendingSignIn.cancelling) return;
    pendingSignIn.cancelling=true;
    render();
  }
  if (name === 'signOut' || name === 'disconnectCalendar') {
    clearTimeout(saveTimer); saveTimer=null; localSettings=null; saving=false; renderGeneration++;
    byId('saveState').textContent='';
  }
  const generation=renderGeneration;
  try {
    actionError=null;
    showError('');
    const next=await api.action(name,payload);
    // Cancellation changes no public profile; its response may arrive after a new attempt starts.
    if (next && name !== 'cancelSignIn') applySnapshot(next,generation);
  }
  catch (error) {
    if (cancellingSignIn && pendingSignIn === cancellingSignIn) {
      cancellingSignIn.cancelling=false;
      render();
    }
    if (generation === renderGeneration && (!cancellingSignIn || pendingSignIn === cancellingSignIn)
      && (!signIn || (pendingSignIn === signIn && !signIn.cancelling))) {
      actionError=error?.message || 'That action could not be completed. Please try again.';
      showError(actionError);
    }
  }
  finally {
    if (signIn && pendingSignIn === signIn) {
      pendingSignIn=null;
      // Preserve an action error while restoring the sign-in controls.
      const message=byId('banner').textContent;
      render();
      if (message) showError(message);
    }
  }
}
async function openTranscript(id, expectedOwnerUserID) {
  const dialog=byId('transcriptDialog');
  if (!expectedOwnerUserID || expectedOwnerUserID !== snapshot?.profile?.userID || transcriptOpening || dialog.open) return;
  transcriptOpening=true;
  const generation=renderGeneration;
  try {
    const result=await api.action('getTranscript',{id,expectedOwnerUserID});
    if (generation!==renderGeneration || expectedOwnerUserID!==snapshot?.profile?.userID
      || typeof result?.text!=='string' || !result.text.trim()) return;
    byId('transcriptTitle').textContent=`Transcript: ${String(result.title || 'Recording')}`;
    byId('transcriptContent').textContent=result.text;
    dialog.showModal();
    byId('transcriptClose').focus();
  } catch(error) {
    if (generation===renderGeneration && expectedOwnerUserID===snapshot?.profile?.userID) {
      actionError=error?.message || 'Transcript is unavailable.';
      showError(actionError);
    }
  } finally { transcriptOpening=false; }
}
byId('transcriptDialog').addEventListener('close',()=>{
  byId('transcriptTitle').textContent='Transcript';
  byId('transcriptContent').textContent='';
});
function collectSettings() {
  const settings=currentSettings();
  document.querySelectorAll('[data-setting]').forEach(input=>settings[input.dataset.setting]=input.checked);
  const audio=document.querySelector('[data-automatic-microphone]')?.value;
  if (audio==='true'||audio==='false') settings.automaticMicrophone=audio==='true';
  const useAll=document.querySelector('[data-calendar="useAll"]');
  if (useAll) {
    settings.selection.useAll=useAll.checked;
    settings.selection.ids=[...document.querySelectorAll('[data-calendar]:not([data-calendar="useAll"]):checked')].map(input=>input.dataset.calendar);
  }
  return settings;
}
function scheduleSave() {
  if (snapshot?.configured === false || !calendarReady()) return;
  microphoneMeetingId=null;
  localSettings=collectSettings();
  if (!localSettings.participantConsent || !localSettings.systemAudioConsent) localSettings.autoJoin=false;
  byId('saveState').textContent='Saving…'; saving=true; clearTimeout(saveTimer);
  saveTimer=setTimeout(async()=>{
    const payload={...localSettings,expectedOwnerUserID:snapshot?.profile?.userID};
    const generation=renderGeneration;
    try { actionError=null; const next=await api.action('saveSettings',payload); if(next) applySnapshot(next,generation); if(generation===renderGeneration) { byId('saveState').textContent='Saved'; showError(snapshot?.error??''); } }
    catch(error){ if(generation===renderGeneration) { byId('saveState').textContent=''; actionError=error?.message||'Could not save settings.'; showError(actionError); } }
    finally { if(generation===renderGeneration) { saving=false; localSettings=null; render(); } }
  },250);
}
document.addEventListener('click', event=>{
  const scroller=event.target.closest('[data-scroll]'); if(scroller) { document.querySelector(`.${scroller.dataset.scroll}`)?.scrollIntoView({behavior:'smooth'}); return; }
  const target=event.target.closest('[data-action]'); if(!target || target.disabled) return;
  const action=target.dataset.action;
  if(action==='setCalendarSource') {
    clearTimeout(saveTimer); saving=false; localSettings=null;
    perform(action,{expectedOwnerUserID:snapshot?.profile?.userID,source:snapshot?.settings?.calendarSource==='outlook'?'google':'outlook'}); return;
  }
  if(action==='finishSetup') {
    const settings=collectSettings();
    if(settings.participantConsent&&settings.systemAudioConsent&&typeof settings.automaticMicrophone==='boolean')
      perform('saveSettings',{...settings,expectedOwnerUserID:snapshot?.profile?.userID});
    return;
  }
  if(action==='playRecording'||action==='revealRecording'||action==='copyTranscript') { perform(action,{id:target.dataset.recordingId,
    ...(action==='playRecording'&&target.dataset.takeId?{takeID:target.dataset.takeId}:{}),expectedOwnerUserID:snapshot?.profile?.userID}); return; }
  if (action === 'dismissRecordingSaved') {
    dismissedSaveID = snapshot?.savedRecordingID;
    render();
    return;
  }
  if(action==='transcribeManualRecording') {
    const recording=(snapshot.recordings??[]).find(item=>item.id===target.dataset.recordingId);
    if(!recording?.manualRecording) return;
    pendingManualTranscription={id:recording.id,ownerUserID:snapshot?.profile?.userID};
    const savedMode=recording.processing?.transcriptionMode;
    byId('manualTranscriptionLocal').checked=savedMode?savedMode==='local':snapshot.settings?.localTranscription===true;
    byId('manualTranscriptionCloud').checked=!byId('manualTranscriptionLocal').checked;
    byId('manualTranscriptionLocal').disabled=savedMode==='cloud';
    byId('manualTranscriptionCloud').disabled=savedMode==='local';
    byId('manualTranscriptionDialog').showModal();
    byId('manualTranscriptionLocal').focus(); return;
  }
  if(action==='cancelManualTranscription') { pendingManualTranscription=null; byId('manualTranscriptionDialog').close(); return; }
  if(action==='confirmManualTranscription') {
    const request=pendingManualTranscription;
    const recording=(snapshot?.recordings??[]).find(item=>item.id===request?.id);
    const ownerUserID=snapshot?.profile?.userID;
    const transcriptionMode=byId('manualTranscriptionLocal').checked?'local':'cloud';
    pendingManualTranscription=null; byId('manualTranscriptionDialog').close();
    if(!recording?.manualRecording || !ownerUserID || request.ownerUserID!==ownerUserID) { showError('The account changed. Refresh your recordings.'); return; }
    void perform('transcribeManualRecording',{id:request.id,transcriptionConfirmed:true,transcriptionMode,expectedOwnerUserID:ownerUserID}); return;
  }
  if(action==='openTranscript') { void openTranscript(target.dataset.recordingId,snapshot?.profile?.userID); return; }
  if(action==='generateLocalSummary') {
    const recording=(snapshot?.recordings??[]).find(item=>item.id===target.dataset.recordingId);
    const ownerUserID=snapshot?.profile?.userID;
    if(!recording||recording.processing?.localOnly!==true||recording.processing?.transcriptReady!==true||!ownerUserID) return;
    if(!window.confirm('Generate a summary with an on-device AI model? The first use downloads about 270 MB. Your transcript stays on this device. If the model is unavailable, Notetaker AI keeps its extractive notes.')) return;
    void perform('generateLocalSummary',{id:recording.id,summaryConfirmed:true,expectedOwnerUserID:ownerUserID});return;
  }
  if(action==='closeTranscript') { byId('transcriptDialog').close(); return; }
  if(action==='setCompanionStartup') { perform(action,{enabled:target.dataset.enabled==='true'}); return; }
  if(action==='listCaptureWindows') { perform(action,{expectedOwnerUserID:snapshot?.profile?.userID}); return; }
  if(action==='startWindowRecording') {
    const continuationEventID=pendingContinuationEventID;
    const resumeEventID=pendingResumeEventID;
    const confirmed=byId('captureWindowConsent').checked;
    if((continuationEventID||resumeEventID) && !confirmed) { showError('Confirm that participants agreed to local recording on this PC.'); return; }
    void perform(action,{expectedOwnerUserID:snapshot?.profile?.userID,sourceID:byId('captureWindowSelect').value,
      consentConfirmed:confirmed,includeMicrophone:byId('captureWindowMicrophone').checked,
      highlightClicks:byId('captureWindowHighlightClicks').checked,
      ...(continuationEventID?{continuationEventID,participantsConfirmed:true}:{}),
      ...(resumeEventID?{resumeEventID,participantsConfirmed:true}:{})}); return;
  }
  if(action==='restartWindowRecording') {
    if(window.confirm('Discard this take and start recording the same window again?')) perform(action,{expectedOwnerUserID:snapshot?.profile?.userID});
    return;
  }
  if(['stopWindowRecording','pauseWindowRecording','resumeWindowRecording'].includes(action)) { perform(action,{expectedOwnerUserID:snapshot?.profile?.userID}); return; }
  if(action==='setWindowDrawing') { perform(action,{expectedOwnerUserID:snapshot?.profile?.userID,enabled:snapshot?.manualCapture?.drawing!==true}); return; }
  if(action==='openLocalCapture') {
    const failure=(snapshot?.recoveryFailures??[]).find(item=>item.meetingID===target.dataset.meetingId
      && recoveryText[item.failureCategory] && Date.now()-Date.parse(item.failedAt)<=15*60*1000
      && Date.parse(item.failedAt)<=Date.now()+60_000);
    if(!snapshot?.profile?.userID) return;
    if(failure) dismissedRecovery.add(`${failure.meetingID}:${failure.failedAt}`);
    render();
    openLocalCapturePanel(target.dataset.eventId||null,'record');
    return;
  }
  if(action==='resumeLocalNote') {
    const eventID=target.dataset.eventId;
    const candidate=(snapshot?.resumeCandidates??[]).find(item=>item.eventID===eventID&&item.recording?.id);
    const row=target.closest('.meeting-row');
    if(!candidate||!row?.querySelector(`[data-resume-consent="${eventID}"]`)?.checked) {
      showError('Confirm participant permission and refresh the current meeting before resuming this note.'); return;
    }
    openLocalCapturePanel(eventID,'resume');return;
  }
  if(action==='continueCloudFailure') {
    const eventID=target.dataset.eventId;
    const row=target.closest('.meeting-row');
    const confirmed=row?.querySelector(`[data-continue-consent="${eventID}"]`)?.checked===true;
    if(!confirmed) { showError('Confirm that participants agreed to local recording on this PC.'); return; }
    const candidate=(snapshot?.resumeCandidates??[]).find(item=>item.eventID===eventID
      && ['lobby_denied','lobby_timeout'].includes(item.failureCategory));
    if(!candidate||candidate.recording?.id) { showError('This meeting is no longer available for local continuation. Refresh your meetings.'); return; }
    openLocalCapturePanel(eventID,'record'); return;
  }
  if (action === 'joinMeeting') {
    const id = target.dataset.meetingId;
    void startMeeting(action, { id, includeMicrophone: microphoneMeetingId === id });
    return;
  }
  if (action === 'cancelJoin' || action === 'stopRecording') {
    void perform(action, {expectedOwnerUserID:snapshot?.profile?.userID});
    return;
  }
  if(action==='shareRecording') {
    const password = target.sharePasswordInput?.value ?? '';
    const expiry = target.shareExpiryInput?.value ?? 'never';
    const payload = { id:target.dataset.recordingId, expectedOwnerUserID:snapshot?.profile?.userID,
      ...(target.dataset.includeTranscript==='true'?{includeTranscript:true}:{}), ...(password?{password}:{}), ...(expiry!=='never'?{expiry}:{}) };
    void perform(action,payload).finally(()=>{ if(target.sharePasswordInput) target.sharePasswordInput.value=''; });
    return;
  }
  if(action==='updateMeetingShareAccess') {
    const password=target.sharePasswordInput?.value??'';
    const expiry=target.shareExpiryInput?.value??'keep';
    const payload={id:target.dataset.recordingId,expectedOwnerUserID:snapshot?.profile?.userID,
      ...(password?{password}:{}),...(target.removePasswordInput?.checked?{removePassword:true}:{}),...(expiry!=='keep'?{expiry}:{})};
    void perform(action,payload).finally(()=>{if(target.sharePasswordInput)target.sharePasswordInput.value='';});
    return;
  }
  if(action==='renameRecording') {
    const recording=(snapshot.recordings??[]).find(item=>item.id===target.dataset.recordingId);
    if (!recording) return;
    const title=window.prompt('Rename saved recording',recording.title||'Recording');
    if(title!==null) void perform(action,{id:recording.id,title,expectedOwnerUserID:snapshot.profile.userID});
    return;
  }
  if(action==='deleteRecording') {
    const recording=(snapshot.recordings??[]).find(item=>item.id===target.dataset.recordingId);
    if (!recording || !window.confirm(`Delete “${recording.title||'Recording'}” from this computer? This removes the local recording only. Any cloud share link remains available.`)) return;
    void perform(action,{id:recording.id,localOnlyConfirmed:true,expectedOwnerUserID:snapshot.profile.userID});
    return;
  }
  perform(action);
});
function clearMeetingLink() {
  byId('meetingLink').value = '';
  byId('meetingLinkConsent').checked = false;
  byId('meetingLinkMicrophone').checked = false;
  byId('manualMeeting').open = false;
}
async function startMeeting(action, payload) {
  if (joinBusy() || !snapshot?.profile?.userID) return;
  if (action === 'joinMeeting' && (!snapshot.settings?.participantConsent || !snapshot.settings?.systemAudioConsent)) return;
  microphoneMeetingId = null;
  clearMeetingLink();
  pendingJoin = true;
  render();
  const generation = renderGeneration;
  try { await perform(action, { ...payload, expectedOwnerUserID:snapshot.profile.userID }); }
  finally {
    if (generation === renderGeneration) {
      pendingJoin = false;
      render();
    }
  }
}
document.addEventListener('change', event => {
  if (event.target.id === 'captureLocalTranscription') {
    const ownerUserID = snapshot?.profile?.userID;
    if (!ownerUserID || calendarReady() || event.target.disabled || pendingLocalTranscriptionPreference) return;
    const request = pendingLocalTranscriptionPreference = { enabled: event.target.checked };
    render();
    void perform('setLocalTranscription', { expectedOwnerUserID: ownerUserID, enabled: request.enabled }).finally(() => {
      if (pendingLocalTranscriptionPreference !== request) return;
      pendingLocalTranscriptionPreference = null;
      render();
    });
    return;
  }
  if (event.target.id==='captureWindowSelect' || event.target.id==='captureWindowConsent')
    renderManualWindowCapture(Boolean(snapshot?.profile?.userID));
  if (event.target.matches('[data-microphone-meeting-id]')) {
    microphoneMeetingId = event.target.checked ? event.target.dataset.microphoneMeetingId : null;
    for (const option of document.querySelectorAll('[data-microphone-meeting-id]')) {
      option.checked = option.dataset.microphoneMeetingId === microphoneMeetingId;
    }
  }
  if (event.target.matches('[data-setting],[data-calendar]') || event.target.matches('[data-automatic-microphone]')) scheduleSave();
});
document.addEventListener('submit', event => {
  if (event.target.id !== 'meetingLinkForm') return;
  event.preventDefault();
  const url = byId('meetingLink').value.trim();
  const participantsConfirmed = byId('meetingLinkConsent').checked;
  if (!url || !participantsConfirmed) return;
  void startMeeting('joinMeetingLink', { url, participantsConfirmed, includeMicrophone: byId('meetingLinkMicrophone').checked });
});
if (api?.onState) api.onState(next=>applySnapshot(next));
if (api?.onMeetingReminder) api.onMeetingReminder(focusReminderMeeting);
if (api?.onOpenLocalCapture) api.onOpenLocalCapture(request=>openLocalCapturePanel(request.eventID,request.mode));
if (api?.state) { const initialGeneration=renderGeneration; api.state().then(next=>applySnapshot(next,initialGeneration)).catch(error=>showError(error?.message||'Notetaker AI could not load its current state.')); }
