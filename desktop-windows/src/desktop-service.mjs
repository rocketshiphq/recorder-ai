import { randomBytes, randomUUID } from 'node:crypto';
import { exactFeedMeeting, routeGoogleMeetings, meetingRoomIdentity, parseMeetingURL } from './google-calendar.mjs';
import { createAttendedMonitor } from './attended-monitor.mjs';
import { meetingOccurrenceKey } from './meeting-coordinator.mjs';
import { normalizeTrimRange } from './trim-range.mjs';
import { summarizeLocally } from './local-extractive-summary.mjs';
import { cleanGeneratedSummary, localSummaryPrompt } from './local-generative-summary.mjs';

const defaults = ownerUserID => ({ownerUserID, autoJoin:false, participantConsent:false,
  systemAudioConsent:false, meetingReminders:false, localTranscription:false, selection:{useAll:true,ids:[]}});
const messages = {
  idle:'Keep Notetaker AI Companion open and this computer awake to check upcoming meetings.',
  scheduled:'Ready for upcoming meetings in your selected calendars.',
  joining:'Opening a dedicated Chrome window with the call microphone and camera off.',
  attended_starting:'Preparing to record the meeting you joined.',
  recording_audio_required:'Choose which audio to record in Settings to resume automatic meeting recording.',
  capturing:'Recording the meeting window and all computer sound. Saved on this computer.',
  saving:'Finishing your local recording.', completed:'Your recording was saved on this computer.',
  close_required:'Close the meeting window Notetaker AI Companion opened, then refresh to continue.',
  calendar_unavailable:'Calendar could not be refreshed. Check your connection or reconnect Google Calendar.',
  failed:'The meeting could not start. Check the meeting and your Chrome profile, then try again.',
  microphone_unavailable:'Notetaker AI Companion could not use the microphone. Check Microphone in Windows Privacy & security settings, then try again.',
  save_failed:'The recording could not be completed. Open the recordings folder to recover available local files.',
  retry_wait:'Notetaker AI Companion will retry the meeting connection shortly.', cancelled:'Meeting setup was cancelled.'
};
const keys = ['ownerUserID','expectedOwnerUserID','autoJoin','participantConsent','systemAudioConsent','automaticMicrophone','meetingReminders','localTranscription','attendedCountdown','attendedAdHoc','selection'];
const selectionKey = value => JSON.stringify({useAll:value.useAll,ids:[...new Set(value.ids)].sort()});
const recordingIssueText = {
  lobby_denied:'The host denied Notetaker AI entry.',
  lobby_timeout:'The host didn’t respond to the admission request.',
  auth:'Notetaker AI couldn’t sign in. Recording hasn’t started.',
  startup:'Notetaker AI couldn’t start recording.',
  capture_interrupted:'Recording stopped early. Part of this meeting may be missing.',
  pending:'Recording hasn’t started. Check whether the host needs to admit Notetaker AI.',
  prolonged_silence:'No sound detected for 90 seconds. Check the meeting audio.',
  capture_stale:'Recording status is out of date. Check whether Notetaker AI is still in the call.',
  failed:'Notetaker AI couldn’t record the full meeting. Check the recording status.',
};

export function desktopLaunchAction(args = []) {
  let action = null;
  for (const arg of args) {
    const next = arg === '--open-recorder' ? 'openRecorder'
      : arg === '--open-notetaker' ? 'openNotetaker' : null;
    if (!next) continue;
    if (action && action !== next) return null;
    action = next;
  }
  return action;
}

export function desktopLocalCaptureRequest(args = []) {
  const found = args.filter(arg => typeof arg === 'string' && arg.toLowerCase().startsWith('reel-notetaker://'));
  if (found.length !== 1) return false;
  try {
    const url = new URL(found[0]);
    if(url.protocol !== 'reel-notetaker:' || !['record-open-call','resume-meeting'].includes(url.hostname)
      || (url.pathname !== '' && url.pathname !== '/') || url.username || url.password || url.port || url.hash) return false;
    const ids=url.searchParams.getAll('id');
    if(!url.search && url.hostname==='record-open-call') return { eventID:null, mode:'record' };
    return ids.length===1 && /^[a-f0-9]{64}$/.test(ids[0]) && [...url.searchParams.keys()].length===1
      ? { eventID:ids[0], mode:url.hostname==='resume-meeting'?'resume':'record' } : false;
  } catch { return false; }
}

export function desktopProductURL(action, org) {
  const path = action === 'openRecorder' ? '/record'
    : action === 'openNotetaker' ? '/notetaker' : null;
  if (!path) throw Error('Unknown product launch.');
  if (!org?.webBase) throw Error('The organization has not configured its web URLs.');
  // Use the same direct capture endpoint as Mac, avoiding legacy /record redirects.
  if (action === 'openRecorder' && org.tabRecorderURL) {
    const capture = new URL(org.tabRecorderURL);
    if (capture.protocol !== 'https:' || ![org.webBase, org.viewerBase].includes(capture.origin)
        || capture.username || capture.password || capture.search || capture.hash || capture.pathname === '/') {
      throw Error('Invalid recorder URL.');
    }
    return capture.href;
  }
  return org.webBase + path;
}

export function desktopBrowserAppArguments(action, org) {
  return [`--app=${desktopProductURL(action, org)}`];
}

export function createCompanionStartup({ app, shell, windowsStore, executable, organizationKey }) {
  // MSIX owns its startup task by app identity across upgrades. Its executable
  // is in a versioned WindowsApps directory, so do not register it via Run.
  if (windowsStore) return {
    state: () => ({ mode: 'windows-settings' }),
    openSettings: () => shell.openExternal('ms-settings:startupapps'),
  };
  if (!app.isPackaged) return null;
  const options = { path: executable, args: [], name: `Reel Companion ${organizationKey}` };
  const enabled = () => app.getLoginItemSettings({ path: options.path, args: options.args }).launchItems
    .some(item => item.name === options.name && item.scope === 'user' && item.enabled);
  return {
    state: () => ({ mode: 'portable', enabled: enabled() }),
    setEnabled(openAtLogin) {
      app.setLoginItemSettings({ ...options, openAtLogin, enabled: openAtLogin });
      if (enabled() !== openAtLogin) throw Error('Windows did not save the startup setting.');
    },
  };
}

/** Main-process composition. Only state()/action() are exposed by the restricted UI preload.
 * All tokens, join URLs, native ownership and output paths remain in this process.
 */
export function createDesktopService({auth,org,store,discover,discoverOutlook,createCoordinator,openExternal,openProduct,openRecordings,openRecording,revealRecording,copyText,exportTrimmedCopy,startup,processor,attendeeCopies,localSummarize,shareMeeting,reminderScheduler,manualCapture,attended,onState=()=>{},fetch:fetcher=globalThis.fetch} = {}) {
  const configured = Boolean(auth && createCoordinator);
  let owner = auth?.getProfile()?.userID ?? null, ownerEmail=auth?.getProfile()?.email ?? null, generation=0, cache=null, calendarController=null;
  let meetingStartPending=false, pulsePromise=null, closed=false, closing=false, error=null, settingsCache=null, settingsRevision=0;
  const activeShares=new Set();
  const activeRecordingOperations=new Map();
  const activeExports=new Map();
  const activeLocalSummaries=new Set();
  let settingsTail=Promise.resolve(),disposePromise=null, lastSavedRecording=null;
  let calendars=[],meetings=[],calendarOwner=null,routingUnavailable=false,recoveryFailures=[],terminalOutcomes=[],
    resumeCandidateMap=new Map(),resumeCandidates=[],activeContinuation=null,
    pendingContinuationClaims=new Set();
  const completedContinuations=new Set();
  const routingMessage='Cloud routing could not be checked. Local Meet and Teams joins are paused. Zoom can continue.';
  const settings = () => {
    const id=auth?.getProfile()?.userID ?? null;
    if (!id) return defaults(null);
    if (settingsCache?.ownerUserID !== id) settingsCache=store.getSettings(id);
    return settingsCache;
  };
  function usingOutlook() { return settings().calendarSource==='outlook' && Boolean(discoverOutlook); }
  function calendarAvailable(profile) { return Boolean(profile?.userID && (usingOutlook() || profile.calendarConnected)); }
  function state() {
    const profile=auth?.getProfile() ?? null, status=coordinator?.getState() ?? {phase:'idle'};
    // Do not surface a previous owner's meeting state while cancellation is saving.
    const currentStatus = !status.ownerUserID || status.ownerUserID === profile?.userID;
    const phase = currentStatus ? status.phase : 'idle';
    const currentSettings = {...settings(),autoJoin:false};
    const needsRecordingAudio = ['idle','scheduled'].includes(phase) && currentSettings.autoJoin &&
      typeof currentSettings.automaticMicrophone !== 'boolean';
    const messageKey = currentStatus && ['attended_starting','microphone_unavailable'].includes(status.reason)
      ? status.reason : needsRecordingAudio ? 'recording_audio_required' : phase;
    const currentCalendar=calendarOwner===profile?.userID;
    return {configured,profile,outlookAvailable:Boolean(discoverOutlook),calendarAvailable:calendarAvailable(profile),settings:structuredClone(currentSettings),startup:startup?.state() ?? null,calendars:structuredClone(currentCalendar?calendars:[]),
      meetingReminderError:reminderScheduler?.error ?? null,
      savedRecordingID: lastSavedRecording?.ownerUserID === profile?.userID ? lastSavedRecording?.id ?? null : null,
      meetings:structuredClone(currentCalendar?meetings:[]),
      recoveryFailures:structuredClone(currentCalendar?recoveryFailures.filter(item=>item.eventID!==activeContinuation?.eventID
        && !completedContinuations.has(`${profile?.userID}:${item.eventID}`))
        .map(({candidate,...item})=>item):[]),
      resumeCandidates:structuredClone(currentCalendar?resumeCandidates.filter(item=>item.eventID!==activeContinuation?.eventID)
        .map(({candidate,occurrenceKey,...item})=>item):[]),
      terminalOutcomes:structuredClone(currentCalendar?terminalOutcomes:[]),recordings:profile ? store.list(profile.userID).map(recording=>({
        ...recording,sharing:activeShares.has(`${profile.userID}:${recording.id}`),localOperation:activeRecordingOperations.get(`${profile.userID}:${recording.id}`)?.label ?? null})) : [],
      status:{phase,message:routingUnavailable && ['idle','scheduled'].includes(phase) ? routingMessage : messages[messageKey] ?? messages.idle},
      manualCapture:(()=>{const value=manualCapture?.state();return value?.ownerUserID && value.ownerUserID!==profile?.userID
        ? {phase:'idle'} : value ?? {phase:'idle'};})(),error};
  }
  function emit() { if (!closed) onState(state()); }
  function recordingSaved({ ownerUserID, recording }) {
    if (closing || closed || auth?.getProfile()?.userID !== ownerUserID) return;
    const processing = store.getProcessing({ ownerUserID, id: recording.id });
    lastSavedRecording = processing?.phase === 'failed' ? null : { ownerUserID, id: recording.take?.id ?? recording.id };
    emit();
    if (processing?.phase === 'pending' && (processing.meeting?.manual !== true || processing.transcriptionMode === 'local')) {
      void processor?.process({ ownerUserID, id: recording.id }).catch(() => {});
    }
  }
  function invalidate() {
    generation++; settingsRevision++; cache=null; calendarController?.abort(); calendarController=null;
    reminderScheduler?.update({owner:null,reminders:false,meetings:[]});
    calendars=[];meetings=[];calendarOwner=null;routingUnavailable=false;recoveryFailures=[];resumeCandidates=[];terminalOutcomes=[];
    resumeCandidateMap.clear();error=null;settingsCache=null;
  }
  async function calendarDiscover(args) {
    if (args.signal?.aborted) throw Error('Calendar refresh cancelled.');
    const profile=auth.getProfile(), key=(usingOutlook()?'outlook:':'google:')+selectionKey(args.selection), version=generation;
    let result;
    if (cache?.ownerUserID === profile?.userID && cache.ownerEmail === profile?.email
      && cache.key === key && Date.now()-cache.at < 10_000) result=cache.result;
    else {
      try {
        result = usingOutlook() ? await discoverOutlook(args) : profile?.calendarConnected ? await discover(args) : null;
      } catch (error) {
        if (!args.pastedLink) throw error;
      }
      const hasCalendarResult = Boolean(result);
      if (!result && args.pastedLink) result = { ownerUserID: profile?.userID, calendars: [], meetings: [] };
      if (!result) throw Error('Connect Google Calendar to continue.');
      if (args.signal?.aborted || version !== generation || result.ownerUserID !== auth.getProfile()?.userID
        || profile?.email !== auth.getProfile()?.email) throw Error('The calendar account changed.');
      if (hasCalendarResult) cache={ownerUserID:result.ownerUserID,ownerEmail:profile.email,key,at:Date.now(),result};
    }
    // Google discovery can be cached briefly; cloud ownership must be fresh before each coordinator refresh/join.
    const routed=await routeGoogleMeetings({auth,snapshot:result,localCalendar:usingOutlook(),routingURL:org && org.meetingServiceURL + '/calendar/desktop?bot_first=1',fetch:fetcher,signal:args.signal,now:args.now,pastedLink:args.pastedLink});
    if (args.signal?.aborted || version !== generation || profile?.userID !== auth.getProfile()?.userID
      || profile?.email !== auth.getProfile()?.email) throw Error('The calendar account changed.');
    routingUnavailable=routed.routingUnavailable;
    const availableRecovery=(routed.recoveryFailures??[]).filter(item=>item&&/^[a-f0-9]{64}$/.test(item.eventID??'')
      && item.candidate?.calendar?.calendar_id && item.candidate?.calendar?.event_id
      && !store.hasCompleted({ownerUserID:result.ownerUserID,occurrenceKey:meetingOccurrenceKey(item.candidate)}));
    resumeCandidates=(routed.resumeCandidates??[]).filter(item=>item&&/^[a-f0-9]{64}$/.test(item.eventID??'')
      &&item.candidate?.calendar?.calendar_id&&item.candidate?.calendar?.event_id)
      .map(item=>{
        const occurrenceKey=meetingOccurrenceKey(item.candidate);
        const recording=occurrenceKey&&typeof store.getCompletedRecordingForOccurrence==='function'
          ? store.getCompletedRecordingForOccurrence({ownerUserID:result.ownerUserID,occurrenceKey,
            calendarID:item.candidate.calendar.calendar_id,eventID:item.candidate.calendar.event_id}) : null;
        return {...item,occurrenceKey,recording,alreadyCompleted:occurrenceKey?store.hasCompleted({ownerUserID:result.ownerUserID,occurrenceKey}):false};
      }).filter(item=>!item.alreadyCompleted||item.recording);
    resumeCandidateMap=new Map(resumeCandidates.map(item=>[item.eventID,item]));
    error=routingUnavailable ? routingMessage : null;
    return {...routed,recoveryFailures:availableRecovery,resumeCandidates};
  }
  async function reportDesktopState({ownerUserID,meeting,state,stopReason}={}) {
    if(!['recording','completed','failed'].includes(state)||ownerUserID!==auth?.getProfile()?.userID
      ||typeof org?.meetingServiceURL!=='string') return false;
    const googleEventID=meeting?.calendar?.event_id,calendarID=meeting?.calendar?.calendar_id;
    if(typeof googleEventID!=='string'||!googleEventID||typeof calendarID!=='string'||!calendarID) return false;
    const profile=auth.getProfile(),version=generation;
    const current=await calendarDiscover({auth,selection:settings().selection,now:new Date()});
    if(version!==generation||auth.getProfile()?.userID!==ownerUserID||profile?.email!==auth.getProfile()?.email) return false;
    const event=(current.desktopEvents??[]).find(item=>item?.calendar_id===calendarID
      &&item.capture_provider==='desktop'&&!item.desktop_entry_required&&!item.desktop_local_first
      &&!item.desktop_entry_claimed&&!item.cloud_owns_entry&&item.status!=='cancelled'&&item.status!=='failed'
      &&exactFeedMeeting(item,{meetings:[meeting]})?.id===meeting.id);
    const now=Date.now();
    if(!event||!/^[a-f0-9]{64}$/.test(event.id??'')||Date.parse(event.start)>now||Date.parse(event.end)<=now) return false;
    const token=await auth.getIdToken();
    if(version!==generation||auth.getProfile()?.userID!==ownerUserID||auth.getProfile()?.email!==profile?.email) return false;
    const url=`${org.meetingServiceURL.replace(/\/$/,'')}/calendar/desktop/${event.id}/state`;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10_000);
    try {
      const response=await fetcher(url,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify({state,recording_enabled_by_user:true,...(state!=='recording'?{stop_reason:stopReason??'unknown'}:{})}),
        redirect:'error',signal:controller.signal});
      if(!response?.ok||response.redirected||(response.url&&response.url!==url)) return false;
      const body=await response.json();
      return body?.status===state;
    } finally { clearTimeout(timer); }
  }
  let attendedMonitor, attendedPolling=false;
  async function blocksScheduled(url) {
    if (!attendedMonitor || !attendedContext()) return false;
    if (attendedMonitor.blocks(url)) return true;
    // The calendar timer and observer run independently. Probe before opening
    // an owned join window, even if the first observation hasn't completed.
    const call=await attended.discover(url);
    return call?.state==='ambiguous_window' || call?.state==='source_unverified' ||
      (call?.state==='attended_call' && sameRoom(call.room,url));
  }
  function sameRoom(a,b) {
    const first=parseMeetingURL(a), second=parseMeetingURL(b);
    return first && second && meetingRoomIdentity(first)===meetingRoomIdentity(second);
  }
  function attendedContext() {
    const current=settings(), profile=auth?.getProfile();
    if (!profile || current.ownerUserID!==profile.userID || !current.participantConsent || !current.systemAudioConsent ||
      current.attendedCountdown===false || closing || closed || attended?.suspended?.() || manualCapture?.isActive() ||
      meetingStartPending || activeContinuation || (coordinator?.isBusy() && !coordinator?.isAttendedStarting())) return null;
    return profile.userID+'|'+generation+'|'+settingsRevision;
  }
  const coordinator=configured ? createCoordinator({auth, calendar:{discover:calendarDiscover},
    // Scheduled desktop entry would open the meeting as the signed-in person.
    // Calendar automation belongs to the cloud Notetaker AI bot. Keep local
    // meeting entry behind the explicit Join action.
    getSettings:()=>({...settings(),autoJoin:false}),
    blocksScheduled,hasCompleted:args=>store.hasCompleted(args),markCompleted:args=>store.markCompleted(args),reportDesktopState}) : null;
  if (attended && coordinator) {
    const routing=attended.createRouting({auth,org,discover,settings,fetch:fetcher});
    attendedMonitor=createAttendedMonitor({discover:attended.discover,prompt:attended.prompt,context:attendedContext,
      microphonePreference:()=>settings().automaticMicrophone,
      resolve:async call=>{
        const route=await routing.resolve({url:call.room});
        if (!route || (!route.meeting && !settings().attendedAdHoc)) return null;
        return {...route,deliverToAttendees:route.meeting?.platform==='google_meet' && Boolean(route.meeting.calendar) && !settings().localTranscription};
      },
      start:(call,route,permitted,microphone)=>coordinator.startAttended(call,route,permitted,microphone)});
  }
  async function pollAttended() {
    if (!attendedMonitor) return;
    if (coordinator.isAttendedActive()) return coordinator.checkAttended();
    if (attendedPolling) return;
    attendedPolling=true;
    try { await attendedMonitor.poll(); }
    finally { attendedPolling=false; }
  }
  const unsubscribeStatus=coordinator?.onStateChange(emit);
  const unsubscribeProcessing=processor?.onStateChange(emit);
  const unsubscribeAuth=auth?.onStateChange(() => {
    const next=auth.getProfile()?.userID ?? null;
    if (owner !== next || ownerEmail !== auth.getProfile()?.email || !calendarAvailable(auth.getProfile())) {
      if (owner !== next && manualCapture?.isActive()) void manualCapture.stop(owner).catch(()=>{});
      if (owner !== next) { lastSavedRecording=null; manualCapture?.clearCatalog(); }
      owner=next;ownerEmail=auth.getProfile()?.email ?? null;invalidate();
    }
    // The coordinator independently invalidates on the same auth notification.
    emit();
    void processor?.resume().catch(()=>{});
  });
  async function pulse() {
    if (!configured || closed || closing) return;
    void attendeeCopies?.resume().catch(()=>{});
    if(activeContinuation?.releasePending) await releaseContinuation({...activeContinuation,stopReason:activeContinuation.releaseStopReason??'unknown'});
    if (pulsePromise) {
      // The network must not hold up an existing recording's local deadline or
      // owned-window checks. New joins still wait for the calendar refresh.
      if (['capturing','saving','close_required'].includes(coordinator.getState().phase)) await coordinator.tick();
      return pulsePromise;
    }
    await reconcileAbandonedContinuationClaims(auth.getProfile()?.userID);
    const operation=(async()=>{
      const profile=auth.getProfile(), version=generation;
      if (!calendarAvailable(profile)) { reminderScheduler?.update({owner:profile?.userID,reminders:false,meetings:[]}); await coordinator.refresh(); await coordinator.tick(); emit(); return; }
      const controller=new AbortController(); calendarController=controller;
      try {
        const result=await calendarDiscover({auth,selection:settings().selection,now:new Date(),signal:controller.signal});
        if (closed || closing || version!==generation || profile.userID!==auth.getProfile()?.userID) return;
        calendarOwner=profile.userID;
        calendars=result.calendars.map(({id,title,primary})=>({id,title,primary:primary===true}));
        recoveryFailures=Array.isArray(result.recoveryFailures)?result.recoveryFailures:[];
        resumeCandidates=Array.isArray(result.resumeCandidates)?result.resumeCandidates:[];
        terminalOutcomes=Array.isArray(result.terminalOutcomes)?result.terminalOutcomes:[];
        const visibleMeetings=result.meetings.map(({id,title,start,end,platform})=>({id,title,start,end,platform}));
        const recordingIssues=[];
        for(const issue of [...recoveryFailures,...(result.recordingWarnings??[])]) {
          const {eventID,candidate:meeting}=issue;
          if(!meeting || eventID===activeContinuation?.eventID || completedContinuations.has(`${profile.userID}:${eventID}`)) continue;
          const kind=issue.warning??issue.failureCategory;
          const message=recordingIssueText[kind];
          visibleMeetings.push({id:meeting.id,title:meeting.title,start:meeting.start,end:meeting.end,platform:meeting.platform,
            recordingIssue:{eventID,message}});
          // A fresh, exact calendar match is enough for a status alert. Only an
          // already observed call gets the specific failure reason in Windows.
          if(profile.calendarConnected && !usingOutlook() && settings().ownerUserID===profile.userID && !attended?.suspended?.()) {
            const brief=issue.failureCategory && !attendedMonitor?.isAttending(meeting.joinURL)
              ? recordingIssueText.failed : message;
            recordingIssues.push({eventID,kind,message:brief});
          }
        }
        reminderScheduler?.update({owner:profile.userID,reminders:settings().meetingReminders,meetings:result.meetings,
          recordingIssues,at:new Date()});
        for(const candidate of resumeCandidates) {
          const meeting=candidate?.meetingID&&candidate.candidate;
          if(meeting && !visibleMeetings.some(item=>item.id===candidate.meetingID))
            visibleMeetings.push({id:candidate.meetingID,title:meeting.title,start:meeting.start,end:meeting.end,platform:meeting.platform,
              cloudManaged:true});
        }
        meetings=visibleMeetings;
        error=result.routingUnavailable ? routingMessage : null;emit(); await coordinator.refresh(); await coordinator.tick();
      } catch {
        if (closed || closing || version!==generation) return;
        cache=null;calendars=[];meetings=[];recoveryFailures=[];resumeCandidates=[];terminalOutcomes=[];
        resumeCandidateMap.clear();
        reminderScheduler?.update({owner:profile?.userID,reminders:false,meetings:[]});
        error=usingOutlook()?'Open classic Outlook with the same work account, then refresh.':'Could not refresh your calendar. Reconnect Google Calendar or try again.';
        await coordinator.cancel();emit();
      } finally { if(calendarController===controller) calendarController=null; }
    })();
    pulsePromise=operation;
    try { await operation; } finally { if(pulsePromise===operation) pulsePromise=null; }
  }
  function requireOwner(expected) {
    const id=auth?.getProfile()?.userID;
    if (!id) throw Error('Please sign in to continue.');
    if (expected !== undefined && expected!==id) throw Error('The account changed. Refresh your settings.');
    return id;
  }
  async function postContinuation({eventID,claimID,action,token,stopReason}) {
    if(!/^[a-f0-9]{64}$/.test(eventID??'') || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(claimID??'')
      || !['begin','release'].includes(action) || !org?.meetingServiceURL || !token) throw Error('This local continuation request is invalid.');
    const url=`${org.meetingServiceURL.replace(/\/$/,'')}/calendar/desktop/${eventID}/continue`;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10_000);
    try {
      const response=await fetcher(url,{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json'},
        body:JSON.stringify({action,claim_id:claimID,participant_consent_attested:true,...(stopReason?{stop_reason:stopReason}:{})}),
        redirect:'error',signal:controller.signal});
      if(response?.status===409) throw Object.assign(Error('This meeting is already handled by another recording.'),{code:'continuation_conflict'});
      if(!response?.ok || response.redirected || (response.url&&response.url!==url)) throw Error('The local continuation could not be verified. Refresh your meetings and try again.');
      const body=await response.json();
      if(body?.status!==(action==='begin'?'begun':'released')) throw Error('The local continuation could not be verified. Refresh your meetings and try again.');
      return body;
    } finally { clearTimeout(timer); }
  }
  async function releaseContinuation({eventID,claimID,token,stopReason}) {
    const current=activeContinuation;
    if(!current || current.eventID!==eventID || current.claimID!==claimID) return;
    try {
      await postContinuation({eventID,claimID,action:'release',token,stopReason});
      await store.removeContinuationReceipt({ownerUserID:current.ownerUserID,eventID:current.eventID,
        claimID:current.claimID,recordingID:current.recordingID});
      if(activeContinuation===current) activeContinuation=null;
      completedContinuations.delete(`${current.ownerUserID}:${current.eventID}`);
    } catch { current.releasePending=true;current.releaseStopReason=stopReason; }
    emit();
  }
  async function reconcileAbandonedContinuationClaims(ownerUserID) {
    if(!ownerUserID||typeof store.listContinuationReceipts!=='function') return;
    for(const receipt of store.listContinuationReceipts(ownerUserID)) {
      if(receipt?.ownerUserID&&receipt.ownerUserID!==ownerUserID) continue;
      if((activeContinuation?.ownerUserID===ownerUserID&&activeContinuation.claimID===receipt.claimID)
        ||pendingContinuationClaims.has(`${ownerUserID}:${receipt.claimID}`)) continue;
      if(!/^[a-f0-9]{64}$/.test(receipt?.eventID??'')
        ||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(receipt?.claimID??'')
        ||!/^[0-9a-f]{32}$/.test(receipt?.recordingID??'')) continue;
      try {
        const token=await auth.getIdToken();
        if(auth.getProfile()?.userID!==ownerUserID) return;
        await postContinuation({eventID:receipt.eventID,claimID:receipt.claimID,action:'release',token,stopReason:'unknown'});
        await store.removeContinuationReceipt({ownerUserID,eventID:receipt.eventID,claimID:receipt.claimID,recordingID:receipt.recordingID});
      } catch { /* Keep uncertain receipts durable for the next owner-bound pulse. */ }
    }
  }
  async function finishContinuation({ownerUserID,continuation,recording,stopReason='unknown'}={}) {
    const claim=activeContinuation;
    if(!claim || claim.ownerUserID!==ownerUserID || claim.eventID!==continuation?.eventID || claim.claimID!==continuation?.claimID) return state();
    let finalReason=['user_stopped','source_lost','permission_revoked','capture_failed','unknown'].includes(stopReason)?stopReason:'unknown';
    if(recording?.playable===true) {
      try { await store.markCompleted({ownerUserID:claim.ownerUserID,occurrenceKey:claim.occurrenceKey,recording}); }
      catch { finalReason='capture_failed'; }
    } else finalReason='capture_failed';
    await releaseContinuation({...claim,stopReason:finalReason});
    emit();
    return state();
  }
  async function action(name,payload) {
    if (closed || closing) throw Error('Notetaker AI Companion is shutting down.');
    let transcriptResponse = null;
    if (['listCaptureWindows','startWindowRecording','stopWindowRecording','restartWindowRecording','pauseWindowRecording','resumeWindowRecording','setWindowDrawing'].includes(name)) {
      if (!manualCapture) throw Error('Native window recording is unavailable in this build.');
      if (name==='listCaptureWindows') {
        if (Object.keys(payload ?? {}).some(key=>!['expectedOwnerUserID'].includes(key))) throw Error('Invalid window picker request.');
        await manualCapture.list(requireOwner(payload?.expectedOwnerUserID));
      } else if (name==='startWindowRecording') {
        if (!payload || typeof payload!=='object' || Array.isArray(payload)
          || Object.keys(payload).some(key=>!['expectedOwnerUserID','sourceID','consentConfirmed','includeMicrophone','highlightClicks','continuationEventID','resumeEventID','participantsConfirmed'].includes(key))
          || typeof payload.sourceID!=='string' || typeof payload.consentConfirmed!=='boolean'
          || (payload.includeMicrophone!==undefined && typeof payload.includeMicrophone!=='boolean')
          || (payload.highlightClicks!==undefined && typeof payload.highlightClicks!=='boolean'))
          throw Error('Invalid window recording request.');
        const ownerID=requireOwner(payload.expectedOwnerUserID), continuationRequested=payload.continuationEventID!==undefined,
          resumeRequested=payload.resumeEventID!==undefined;
        if(continuationRequested&&resumeRequested) throw Error('Choose either a new local segment or an existing saved note.');
        const linked=continuationRequested||resumeRequested;
        let continuationData=null, continuationClaim=null, takeID=null;
        if(linked) {
          const eventID=continuationRequested?payload.continuationEventID:payload.resumeEventID;
          if(!/^[a-f0-9]{64}$/.test(eventID) || payload.participantsConfirmed!==true || payload.consentConfirmed!==true
            || !settings().participantConsent || !settings().systemAudioConsent || usingOutlook())
            throw Error('Confirm participant permission and choose a current Google Calendar meeting to continue.');
          if(activeContinuation) throw Error('Another local continuation is already active.');
          const version=generation,revision=settingsRevision;cache=null;await pulse();
          if(version!==generation || requireOwner()!==ownerID) throw Error('Your account or calendar changed. Refresh and try again.');
          const candidate=resumeCandidateMap.get(eventID);
          if(!candidate || Date.parse(candidate.candidate?.start)>Date.now() || Date.parse(candidate.candidate?.end)<=Date.now())
            throw Error('This meeting is no longer available for local continuation. Refresh your meetings.');
          if(continuationRequested&&!candidate.failureCategory)
            throw Error('This cloud failure cannot be continued as a linked meeting note. Refresh your meetings.');
          if(resumeRequested&&(!candidate.recording?.id||!candidate.occurrenceKey
            ||typeof store.getCompletedRecordingForOccurrence!=='function'))
            throw Error('No saved local note matches this ongoing meeting. Refresh your meetings.');
          if(continuationRequested&&candidate.recording?.id)
            throw Error('A saved local note already exists. Choose Resume local note to append this take.');
          const token=await auth.getIdToken();
          if(version!==generation || revision!==settingsRevision || requireOwner()!==ownerID) throw Error('Your account or calendar changed. Refresh and try again.');
          if(activeContinuation || pendingContinuationClaims.size || manualCapture.isActive())
            throw Error('Another local recording is already active.');
          const claimID=randomUUID();
          const recordingID=resumeRequested?candidate.recording.id:randomBytes(16).toString('hex');
          const occurrenceKey=candidate.occurrenceKey??meetingOccurrenceKey(candidate.candidate);
          if(!occurrenceKey) throw Error('The calendar occurrence could not be verified for local recording.');
          takeID=resumeRequested?randomBytes(16).toString('hex'):null;
          continuationClaim={eventID,claimID,ownerUserID:ownerID,recordingID,token,
            meetingID:candidate.meetingID,meeting:candidate.privateLocalOnly
              ? {...candidate.candidate,privateLocalOnly:true,attendeeEmails:[]} : candidate.candidate,occurrenceKey,
            ...(resumeRequested?{resumeRecordingID:recordingID,resumeOccurrenceKey:occurrenceKey,resumeTakeID:takeID}:{})};
          const pendingKey=`${ownerID}:${claimID}`;
          pendingContinuationClaims.add(pendingKey);
          try {
            await store.saveContinuationReceipt({ownerUserID:ownerID,eventID,claimID,recordingID});
            try { await postContinuation({eventID,claimID,action:'begin',token}); }
            catch(error) {
              if(error?.code==='continuation_conflict') {
                await store.removeContinuationReceipt({ownerUserID:ownerID,eventID,claimID,recordingID});
                throw error;
              }
              // A timed-out begin can still have reached the service. Retire this
              // claim ID so a lost response cannot leave an invisible active lease.
              try {
                await postContinuation({eventID,claimID,action:'release',token,stopReason:'capture_failed'});
                await store.removeContinuationReceipt({ownerUserID:ownerID,eventID,claimID,recordingID});
              } catch {}
              throw error;
            }
            activeContinuation=continuationClaim;
          } finally { pendingContinuationClaims.delete(pendingKey); }
          if(version!==generation || revision!==settingsRevision || auth.getProfile()?.userID!==ownerID
            || closing || closed || Date.parse(continuationClaim.meeting.end)<=Date.now()) {
            await releaseContinuation({...continuationClaim,stopReason:'permission_revoked'});
            throw Error('The meeting, account or recording permission changed. Refresh and try again.');
          }
          continuationData={eventID,claimID};
        } else if(payload.participantsConfirmed!==undefined) throw Error('Participant attestation requires a verified calendar continuation.');
        const meetingPhase=coordinator?.getState()?.phase ?? 'idle';
        if (meetingStartPending || (activeContinuation && !linked) || ['joining','capturing','saving','close_required','retry_wait'].includes(meetingPhase)) {
          if(continuationClaim) await releaseContinuation({...continuationClaim,stopReason:'capture_failed'});
          throw Error('Finish the current meeting recording before starting a window recording.');
        }
        try {
          await manualCapture.start({ownerUserID:ownerID,sourceID:payload.sourceID,
            consentConfirmed:payload.consentConfirmed,includeMicrophone:payload.includeMicrophone ?? false,
            highlightClicks:payload.highlightClicks ?? true,
            ...(linked?{meeting:continuationClaim.meeting,continuation:continuationData,
              participantsConfirmed:true,
              ...(resumeRequested?{resumeRecordingID:continuationClaim.resumeRecordingID,
                resumeOccurrenceKey:continuationClaim.resumeOccurrenceKey,resumeTakeID:continuationClaim.resumeTakeID}
                :{recordingID:continuationClaim.recordingID})}:{})});
          if(linked) completedContinuations.add(`${ownerID}:${continuationClaim.eventID}`);
        } catch(error) {
          if(continuationClaim) await releaseContinuation({...continuationClaim,stopReason:'capture_failed'});
          throw error;
        }
      } else if (name==='setWindowDrawing') {
        if (typeof payload?.enabled!=='boolean' || Object.keys(payload).some(key=>!['expectedOwnerUserID','enabled'].includes(key)))
          throw Error('Invalid drawing request.');
        await manualCapture.setDrawing(requireOwner(payload.expectedOwnerUserID ?? null),payload.enabled);
      } else {
        if (Object.keys(payload ?? {}).some(key=>!['expectedOwnerUserID','stopReason'].includes(key))) throw Error('Invalid window stop request.');
        if(payload?.stopReason!==undefined && !['user_stopped','source_lost','permission_revoked','capture_failed','unknown'].includes(payload.stopReason))
          throw Error('Invalid recording stop reason.');
        const ownerID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (name==='stopWindowRecording') await manualCapture.stop(ownerID,payload?.stopReason??'user_stopped');
        else if (name==='restartWindowRecording') await manualCapture.restart(ownerID);
        else await manualCapture.setPaused(ownerID,name==='pauseWindowRecording');
      }
      emit();
    }
    else if (name==='openLibrary') {
      if (!org) throw Error('The organization has not configured its web URLs.');
      await openExternal(org.notesBaseURL);
    }
    else if (name==='openRecorder' || name==='openNotetaker') await openProduct(name);
    else if (name==='openRecordings') await openRecordings(requireOwner());
    else if (name==='openStartupSettings' && startup?.openSettings) await startup.openSettings();
    else if (name==='setCompanionStartup' && startup?.setEnabled) {
      if (typeof payload?.enabled !== 'boolean') throw Error('Choose whether Notetaker AI Companion should open when you sign in to Windows.');
      startup.setEnabled(payload.enabled);
    }
    else {
      if (!configured && !['renameRecording','deleteRecording'].includes(name)) throw Error('Automatic meetings are unavailable in this build.');
      if (name==='signIn' || name==='connectCalendar') {
        await auth.signIn({connectCalendar:name==='connectCalendar'});
        invalidate();owner=auth.getProfile()?.userID ?? null; await pulse();
      } else if(name==='cancelSignIn') auth.cancelSignIn();
      else if(name==='signOut') {
        if(manualCapture?.isActive()) await manualCapture.stop(requireOwner(),activeContinuation?'permission_revoked':'user_stopped');
        else if(activeContinuation) await releaseContinuation({...activeContinuation,stopReason:'permission_revoked'});
        auth.signOut();await coordinator.cancel();
      }
      else if(name==='disconnectCalendar') {
        const id=requireOwner();
        if(manualCapture?.isActive()) await manualCapture.stop(id,activeContinuation?'permission_revoked':'user_stopped');
        else if(activeContinuation) await releaseContinuation({...activeContinuation,stopReason:'permission_revoked'});
        auth.disconnectCalendar();await coordinator.cancel();
        const write=settingsTail.catch(()=>{}).then(()=>{
          const value=store.getSettings(id);
          return store.saveSettings({...value,ownerUserID:id,expectedOwnerUserID:id,autoJoin:false,meetingReminders:false});
        });
        settingsTail=write;write.catch(()=>{});await write;
      } else if (name === 'setLocalTranscription') {
        const id = requireOwner(payload?.expectedOwnerUserID ?? null);
        if (typeof payload.enabled !== 'boolean' || Object.keys(payload).some(key => !['expectedOwnerUserID','enabled'].includes(key))) {
          throw Error('Choose whether to transcribe recordings on this computer.');
        }
        const version = generation, revision = settingsRevision;
        const write = settingsTail.catch(() => {}).then(() => {
          const isCurrent = version === generation && auth.getProfile()?.userID === id;
          if (payload.enabled && !isCurrent) return null;
          const current = store.getSettings(id);
          return store.saveSettings({ ...current, ownerUserID: id, expectedOwnerUserID: id, localTranscription: payload.enabled });
        });
        settingsTail = write;
        const saved = await write;
        if (version !== generation || requireOwner() !== id) throw Error('The account changed. Refresh your settings.');
        if (revision === settingsRevision) { settingsCache = saved; error = null; emit(); }
      } else if(name==='saveSettings' || name==='setCalendarSource') {
        const switching=name==='setCalendarSource';
        let source=settings().calendarSource ?? 'google';
        if (switching) {
          requireOwner(payload?.expectedOwnerUserID ?? null);
          if (!discoverOutlook || !['google','outlook'].includes(payload.source)) throw Error('Unknown calendar source.');
          source=payload.source;
          if (source===(settings().calendarSource ?? 'google')) return state();
          if (['joining','capturing','saving','close_required'].includes(coordinator.getState().phase))
            throw Error('Finish the current recording before changing calendars.');
          const current=settings();
          payload={...defaults(current.ownerUserID),expectedOwnerUserID:current.ownerUserID,localTranscription:current.localTranscription};
          generation++; calendarOwner=null; calendars=[]; meetings=[];
        } else if ((payload?.calendarSource ?? 'google') !== source) throw Error('Your calendar source changed. Refresh setup.');
        if (payload && Object.hasOwn(payload,'calendarSource')) {
          payload={...payload}; delete payload.calendarSource;
        }
        if (!payload || typeof payload!=='object' || Array.isArray(payload) || Object.keys(payload).some(key=>!keys.includes(key)))
          throw Error('Invalid recording settings.');
        const id=requireOwner(payload.expectedOwnerUserID), version=generation;
        if (payload.expectedOwnerUserID!==id || (payload.ownerUserID!==undefined && payload.ownerUserID!==id))
          throw Error('The account changed. Refresh your settings.');
        if (['attendedCountdown','attendedAdHoc','automaticMicrophone'].some(key=>payload[key]!==undefined && typeof payload[key]!=='boolean')
          || ![payload.autoJoin,payload.participantConsent,payload.systemAudioConsent,payload.meetingReminders,payload.localTranscription].every(flag=>typeof flag==='boolean')
          || typeof payload.selection?.useAll!=='boolean' || !Array.isArray(payload.selection.ids)
          || payload.selection.ids.length>250 || payload.selection.ids.some(value=>typeof value!=='string'||!value||value.length>1024))
          throw Error('Invalid recording settings.');
        const requestedScheduledEntry=payload.autoJoin===true;
        const automaticMicrophone=payload.automaticMicrophone ?? settings().automaticMicrophone;
        const next={ownerUserID:id,...(source==='outlook'?{calendarSource:source}:{}),autoJoin:false,
          attendedCountdown:payload.attendedCountdown ?? settings().attendedCountdown ?? true,
          attendedAdHoc:payload.attendedAdHoc ?? settings().attendedAdHoc ?? false,
          ...(automaticMicrophone === undefined ? {} : {automaticMicrophone}),
          participantConsent:payload.participantConsent,systemAudioConsent:payload.systemAudioConsent,meetingReminders:payload.meetingReminders,localTranscription:payload.localTranscription,
          selection:{useAll:payload.selection.useAll,ids:[...new Set(payload.selection.ids)]}};
        if(next.autoJoin && !calendarAvailable(auth.getProfile())) throw Error('Connect Google Calendar first.');
        const revision=++settingsRevision, changed=JSON.stringify(settings())!==JSON.stringify(next);
        let cancellation=Promise.resolve();
        if(changed) {
          // Revoke immediately, before disk I/O; only durable settings can enable a new capture.
          attendedMonitor?.reset();settingsCache={...next,autoJoin:false,attendedCountdown:false};cache=null;calendarController?.abort();
          if(!next.meetingReminders) reminderScheduler?.update({owner:id,reminders:false,meetings:[]});
          cancellation=coordinator.cancel();
        }
        // Enqueue at action arrival, before awaiting cancellation, so a slower
        // older enable can never persist after a newer disable.
        const write=settingsTail.catch(()=>{}).then(async()=>{
          await cancellation;
          // A stale enable is discarded. An already requested revocation is
          // still persisted to its original owner's private settings.
          if((version!==generation || auth.getProfile()?.userID!==id) && requestedScheduledEntry) return null;
          return store.saveSettings({...next,expectedOwnerUserID:id});
        });
        settingsTail=write;
        // A caller may disappear during shutdown; keep rejections observed.
        write.catch(()=>{});
        const saved=await write;
        if(activeContinuation && (!next.participantConsent || !next.systemAudioConsent) && manualCapture?.isActive())
          await manualCapture.stop(id,'permission_revoked');
        if (version!==generation || requireOwner()!==id) throw Error('The account changed. Refresh your settings.');
        if (revision!==settingsRevision) return state();
        settingsCache=saved;error=null;emit();await pulse();
      } else if(name==='joinMeeting' || name==='joinMeetingLink') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (manualCapture?.isActive()) throw Error('Stop the manual window recording before starting a meeting recording.');
        const pasted = name==='joinMeetingLink';
        const allowed = ['expectedOwnerUserID', 'includeMicrophone', ...(pasted ? ['url', 'participantsConfirmed'] : ['id'])];
        if (Object.keys(payload).some(key => !allowed.includes(key))
          || (payload.includeMicrophone !== undefined && typeof payload.includeMicrophone !== 'boolean'))
          throw Error('Invalid meeting request.');
        if (pasted && (typeof payload.url !== 'string' || payload.url.length > 8_192 || payload.participantsConfirmed !== true))
          throw Error('Enter a meeting link and confirm that participants agreed to recording.');
        if (!pasted && (typeof payload.id !== 'string' || !payload.id || payload.id.length > 4_096))
          throw Error('Choose a meeting from your calendar.');
        const version=generation, revision=settingsRevision;
        await settingsTail;
        if (version!==generation || revision!==settingsRevision || requireOwner()!==id || closing)
          throw Error('Your account or recording settings changed. Refresh and try again.');
        if (manualCapture?.isActive()) throw Error('Stop the manual window recording before starting a meeting recording.');
        cache=null;
        if (meetingStartPending) throw Error('A meeting join is already in progress.');
        meetingStartPending=true;
        try {
          await coordinator.joinMeeting({ ownerUserID:id, microphone:payload.includeMicrophone === true,
            ...(pasted ? { url:payload.url, participantsConfirmed:payload.participantsConfirmed } : { meetingId:payload.id }) });
        } finally { meetingStartPending=false; }
      } else if(name==='cancelJoin') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null);
        await coordinator.cancelJoin(id);
      } else if(name==='retryProcessing') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null);
        const processing=typeof payload?.id==='string' && store.getProcessing({ownerUserID:id,id:payload.id});
        if (!processing) throw Error('Recording is unavailable.');
        if (processing.meeting?.manual) throw Error('Choose local or cloud transcription for this recording.');
        void processor?.process({ownerUserID:id,id:payload.id}).catch(()=>{});
      } else if(name==='transcribeManualRecording') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!payload || typeof payload!=='object' || Array.isArray(payload)
          || Object.keys(payload).some(key=>!['expectedOwnerUserID','id','transcriptionConfirmed','transcriptionMode'].includes(key))
          || typeof payload.id!=='string' || !/^[0-9a-f]{32}$/.test(payload.id)
          || payload.transcriptionConfirmed!==true || !['local','cloud'].includes(payload.transcriptionMode)
          || typeof processor?.process!=='function')
          throw Error('Choose a transcription mode and confirm transcription for this saved recording.');
        const recording=store.list(id).find(item=>item.id===payload.id);
        const processing=store.getProcessing({ownerUserID:id,id:payload.id});
        if (!recording?.manualRecording || processing?.meeting?.manual!==true)
          throw Error('This saved manual recording is unavailable.');
        if (processing.transcriptionMode && processing.transcriptionMode!==payload.transcriptionMode)
          throw Error('This recording already has a saved transcription mode. Retry with that mode.');
        await processor.process({ownerUserID:id,id:payload.id,transcriptionMode:payload.transcriptionMode});
        requireOwner(id);
      } else if(name==='generateLocalSummary') {
        const ownerUserID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if(!payload||typeof payload!=='object'||Array.isArray(payload)
          ||Object.keys(payload).some(key=>!['expectedOwnerUserID','id','summaryConfirmed'].includes(key))
          ||!/^[0-9a-f]{32}$/.test(payload.id??'')||payload.summaryConfirmed!==true)
          throw Error('Confirm on-device AI summarization for this saved recording.');
        const recording=store.list(ownerUserID).find(item=>item.id===payload.id);
        const processing=store.getProcessing({ownerUserID,id:payload.id});
        if(!recording||processing?.localOnly!==true||processing.transcriptComplete!==true
          ||!processing.text?.trim()||!Array.isArray(processing.segments)||!processing.segments.length)
          throw Error('A completed local-only transcript is required for an on-device summary.');
        const summaryKey=`${ownerUserID}:${payload.id}`;
        if(activeLocalSummaries.has(summaryKey))throw Error('An on-device summary is already running for this recording.');
        const duration=Number.isFinite(recording.durationSeconds)?recording.durationSeconds:
          Math.max(0,...processing.segments.map(segment=>Number.isFinite(segment.end)?segment.end:0));
        const fallback=summarizeLocally(processing.segments,duration);
        let generated=null;
        activeLocalSummaries.add(summaryKey);
        try{
          if(typeof localSummarize==='function'){
            try{
              const result=await localSummarize({ownerUserID,id:payload.id,text:localSummaryPrompt(processing.segments)});
              if(result?.engine==='T5-CNN-25K q8')generated=cleanGeneratedSummary(result.text);
            }catch{}
          }
          requireOwner(ownerUserID);
          const latest=store.getProcessing({ownerUserID,id:payload.id});
          if(latest?.localOnly!==true||latest.transcriptComplete!==true||latest.text!==processing.text)
            throw Error('The saved transcript changed. Refresh your recordings.');
          await store.saveProcessing({ownerUserID,id:payload.id,processing:{...latest,phase:'completed',error:null,
            summary:generated??fallback.summary,suggestedTitle:fallback.suggestedTitle,chapters:fallback.chapters,
            summaryEngine:generated?'t5-cnn-25k-local':(fallback.summary||fallback.suggestedTitle||fallback.chapters.length?'extractive-local':null)}});
          requireOwner(ownerUserID);
        }finally{activeLocalSummaries.delete(summaryKey);}
      } else if(name==='playRecording') {
        const ownerUserID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!/^[0-9a-f]{32}$/.test(payload?.id ?? '')
          || Object.keys(payload??{}).some(key=>!['expectedOwnerUserID','id','takeID'].includes(key))
          || (payload?.takeID!==undefined&&!/^[0-9a-f]{32}$/.test(payload.takeID))
          || typeof openRecording !== 'function') throw Error('Recording is unavailable.');
        const file=payload.takeID&&typeof store.getTakePath==='function'
          ? store.getTakePath({ownerUserID,id:payload.id,takeID:payload.takeID})
          : store.getRecordingPath({ownerUserID,id:payload.id});
        requireOwner(ownerUserID);
        if (!file) throw Error('Recording is unavailable.');
        await openRecording(file);
      } else if(name==='revealRecording') {
        const ownerUserID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!/^[0-9a-f]{32}$/.test(payload?.id ?? '') || typeof revealRecording !== 'function') throw Error('Recording is unavailable.');
        const file=store.getRecordingPath({ownerUserID,id:payload.id});
        requireOwner(ownerUserID);
        if (!file) throw Error('Recording is unavailable.');
        revealRecording(file);
      } else if(name==='copyTranscript') {
        const ownerUserID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!/^[0-9a-f]{32}$/.test(payload?.id ?? '') || typeof copyText !== 'function') throw Error('Transcript is unavailable.');
        const processing=store.getProcessing({ownerUserID,id:payload.id});
        if (processing?.transcriptComplete !== true || !processing.text?.trim()) throw Error('Transcript is unavailable.');
        requireOwner(ownerUserID);
        copyText(processing.text);
      } else if(name==='getTranscript') {
        const ownerUserID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!payload || typeof payload!=='object' || Array.isArray(payload)
          || Object.keys(payload).some(key=>!['id','expectedOwnerUserID'].includes(key))
          || !/^[0-9a-f]{32}$/.test(payload.id ?? '')) throw Error('Transcript is unavailable.');
        const recording=store.list(ownerUserID).find(item=>item.id===payload.id);
        const processing=store.getProcessing({ownerUserID,id:payload.id});
        if (!recording || processing?.transcriptComplete !== true || !processing.text?.trim()) throw Error('Transcript is unavailable.');
        requireOwner(ownerUserID);
        transcriptResponse={title:recording.title,text:processing.text};
      } else if(name==='exportTrimmedCopy') {
        const ownerUserID=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!payload||typeof payload!=='object'||Array.isArray(payload)
          ||Object.keys(payload).some(key=>!['expectedOwnerUserID','id','takeID','start','end'].includes(key))
          ||!/^[0-9a-f]{32}$/.test(payload.id??'')
          ||(payload.takeID!==undefined&&!/^[0-9a-f]{32}$/.test(payload.takeID))
          ||typeof exportTrimmedCopy !== 'function') throw Error('Recording export is unavailable.');
        const recording=store.list(ownerUserID).find(item=>item.id===payload.id);
        const multipleTakes=(recording?.takes?.length??0)>1;
        if(multipleTakes&&!payload.takeID) throw Error('Choose a take to export from this multi-take note.');
        const takeIndex=multipleTakes?recording.takes.findIndex(take=>take.id===payload.takeID):-1;
        const take=multipleTakes&&takeIndex>=0?recording.takes[takeIndex]:null;
        const file=take?store.getTakePath?.({ownerUserID,id:payload.id,takeID:payload.takeID}):!multipleTakes&&!payload.takeID
          ?store.getRecordingPath({ownerUserID,id:payload.id}):null;
        const range=normalizeTrimRange(payload.start,payload.end,take?.durationSeconds??recording?.durationSeconds,
          {allowFullRange:multipleTakes&&Boolean(take)});
        if (!recording || !file || !range) throw Error('Choose a valid trim range within this saved recording.');
        const key=`${ownerUserID}:${recording.id}`;
        if(activeExports.has(key)) throw Error('This recording is already being exported.');
        const exporting=(async()=>{
          const title=multipleTakes?`${recording.title} - Take ${takeIndex+1}`:recording.title;
          await exportTrimmedCopy({ownerUserID,id:recording.id,file,title,...range});
          requireOwner(ownerUserID);
        })();
        activeExports.set(key,exporting);
        try { await exporting; }
        finally { if(activeExports.get(key)===exporting) activeExports.delete(key); }
      } else if(name==='shareRecording') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (typeof payload?.id !== 'string') throw Error('Meeting sharing is unavailable.');
        const recording=store.list(id).find(item=>item.id===payload.id);
        if((recording?.takes?.length??0)>1) throw Error('This note has multiple takes. Export each labeled take before sharing.');
        if (!shareMeeting) throw Error('Meeting sharing is unavailable.');
        const key=`${id}:${payload.id}`;activeShares.add(key);emit();
        try { await shareMeeting.share({ownerUserID:id,id:payload.id,...(payload.includeTranscript === true ? { includeTranscript:true } : {}),
          ...(typeof payload.password === 'string' ? { password:payload.password } : {}),
          ...(typeof payload.expiry === 'string' ? { expiry:payload.expiry } : {})}); }
        finally { activeShares.delete(key);emit(); }
      } else if(name==='updateMeetingShareAccess') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null);
        if (!payload || typeof payload!=='object' || Array.isArray(payload)
          || Object.keys(payload).some(key=>!['expectedOwnerUserID','id','password','removePassword','expiry'].includes(key))
          || typeof payload.id!=='string' || !/^[0-9a-f]{32}$/.test(payload.id)
          || (payload.password!==undefined && (typeof payload.password!=='string' || payload.password.length>1024))
          || (payload.removePassword!==undefined && typeof payload.removePassword!=='boolean')
          || (payload.expiry!==undefined && typeof payload.expiry!=='string') || !shareMeeting?.updateAccess)
          throw Error('Invalid meeting link settings.');
        const key=`${id}:${payload.id}`;activeShares.add(key);emit();
        try { await shareMeeting.updateAccess({ownerUserID:id,id:payload.id,
          ...(typeof payload.password==='string' && payload.password ? {password:payload.password}:{}),
          ...(payload.removePassword===true ? {removePassword:true}:{}),
          ...(typeof payload.expiry==='string' ? {expiry:payload.expiry}:{})}); }
        finally { activeShares.delete(key);emit(); }
      } else if(name==='renameRecording' || name==='deleteRecording') {
        const id=requireOwner(payload?.expectedOwnerUserID ?? null), deleting=name==='deleteRecording';
        const allowed=deleting?['expectedOwnerUserID','id','localOnlyConfirmed']:['expectedOwnerUserID','id','title'];
        if (!payload || typeof payload!=='object' || Array.isArray(payload) || Object.keys(payload).some(key=>!allowed.includes(key))
          || typeof payload.id!=='string' || (deleting ? payload.localOnlyConfirmed!==true : typeof payload.title!=='string'))
          throw Error(deleting ? 'Confirm that this action deletes only the local copy.' : 'Invalid recording title.');
        if (typeof store[deleting?'deleteRecording':'rename']!=='function') throw Error('Local recording management is unavailable.');
        const version=generation,key=`${id}:${payload.id}`,operation={label:deleting?'deleting':'renaming'};
        activeRecordingOperations.set(key,operation);emit();
        try {
          const args={ownerUserID:id,expectedOwnerUserID:id,id:payload.id,
            isCurrent:()=>version===generation&&auth.getProfile()?.userID===id,
            ...(deleting?{}:{title:payload.title})};
          if (deleting) {
            attendeeCopies?.cancel(payload.id);
            await store.deleteRecording({...args,localOnlyConfirmed:true});
          } else await store.rename(args);
          if (version!==generation || requireOwner()!==id) throw Error('The account changed. Refresh your recordings.');
        } finally { if(activeRecordingOperations.get(key)===operation) activeRecordingOperations.delete(key);emit(); }
      } else if(name==='stopRecording') {
        // Renderer requests identify their owner. Recorder events can still stop capture during cleanup.
        if (payload !== undefined && Object.keys(payload??{}).some(key=>!['expectedOwnerUserID','stopReason'].includes(key)))
          throw Error('Invalid recording stop request.');
        if(payload?.stopReason!==undefined && !['user_stopped','source_lost','permission_revoked','capture_failed','unknown'].includes(payload.stopReason))
          throw Error('Invalid recording stop reason.');
        const ownerID=payload!==undefined?requireOwner(payload?.expectedOwnerUserID ?? null):null;
        const stopReason=payload?.stopReason??'user_stopped';
        if (manualCapture?.isActive()) await manualCapture.stop(ownerID??requireOwner(),stopReason);
        else await coordinator.stop(stopReason);
        emit();
      }
      else if(name==='refresh') { cache=null;await pulse(); }
      else throw Error('Unknown Notetaker AI Companion action.');
    }
    return transcriptResponse ?? state();
  }
  function dispose() {
    if(closed) return Promise.resolve();
    if(disposePromise) return disposePromise;
    closing=true;attendedMonitor?.dispose();calendarController?.abort();auth?.cancelSignIn();processor?.cancel();attendeeCopies?.cancel();
    disposePromise=(async()=>{
      // Consent mutations are durable before the process may exit.
      const cancellation=Promise.allSettled([coordinator?.cancel(),manualCapture?.dispose?.()]);
      // Keep the app process alive until native exporters release their input
      // and temporary output files; Electron's before-quit handler awaits us.
      await Promise.allSettled([...activeExports.values()]);
      try { await settingsTail; }
      catch {
        await cancellation;
        const failure=Error('Your latest recording settings have not been saved. Free disk space or restore access to your local files, then retry saving before quitting.');
        failure.code='settings_not_saved';throw failure;
      }
      await cancellation;await coordinator?.dispose();reminderScheduler?.dispose();
      processor?.dispose();attendeeCopies?.dispose();closed=true;unsubscribeStatus?.();unsubscribeProcessing?.();unsubscribeAuth?.();
    })().catch(cause=>{closing=false;disposePromise=null;throw cause;});
    return disposePromise;
  }
  return {state,action,pulse,recordingSaved,pollAttended,resetAttended:()=>{
    attendedMonitor?.reset();
    if (coordinator?.isAttendedActive?.() || coordinator?.isAttendedStarting?.()) void coordinator.stop('meeting_uncertain').catch(()=>{});
  },finishContinuation,dispose};
}
