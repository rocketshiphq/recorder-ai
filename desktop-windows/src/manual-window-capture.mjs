import { randomUUID } from 'node:crypto';
import { captureWindowPreview } from './capture-window-preview.mjs';

const check = (condition, message) => { if (!condition) throw Error(message); };
const WINDOW_SOURCE = /^window:([1-9][0-9]{0,19}):[01]$/;

/** Main-process-only picker and capture controller for a user-selected window. */
export function createManualWindowCapture({ desktopCapturer, recorder, getProfile, verifyMeetingWindow,
  getExcludedWindowHandles = () => [], onState = () => {}, onFinished = () => {} } = {}) {
  check(typeof desktopCapturer?.getSources === 'function' && typeof recorder?.start === 'function'
    && typeof recorder?.stop === 'function' && typeof getProfile === 'function', 'Manual window capture is unavailable.');
  let choices = new Map(), catalogOwner = null, active = null, pendingStart = null, pendingStop = null,
    pendingStopOwner = null, state = { phase: 'idle' };
  const publish = value => { state = value; try { onState(state); } catch {} };
  function owner(expected) {
    check(typeof expected === 'string' && expected && getProfile()?.userID === expected,
      'Sign in to Notetaker AI to capture a window.');
  }
  function current(capture) { return getProfile()?.userID === capture.ownerUserID; }
  async function verifyLinkedSource(capture) {
    try { return await verifyMeetingWindow?.({hwnd:capture.hwnd,url:capture.meeting.joinURL}) === true; }
    catch { return false; }
  }
  function watchLinkedSource(capture) {
    capture.sourceCheck = setTimeout(async () => {
      if (active !== capture) return;
      const verified = await verifyLinkedSource(capture);
      if (active !== capture) return;
      if (!verified || !current(capture)) {
        await stop(capture.ownerUserID,'source_lost').catch(() => {});
        return;
      }
      watchLinkedSource(capture);
    }, 2000);
    capture.sourceCheck.unref?.();
  }
  async function list(ownerUserID) {
    owner(ownerUserID);
    check(!isActive(), 'Stop the current recording before choosing another window.');
    const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 192, height: 120 } });
    owner(ownerUserID);
    choices = new Map(); catalogOwner = ownerUserID;
    const excluded = new Set(getExcludedWindowHandles().map(String));
    const options = [];
    for (const source of sources) {
      const match = WINDOW_SOURCE.exec(source?.id ?? '');
      if (!match || excluded.has(match[1])) continue;
      const id = randomUUID();
      const title = String(source.name ?? '').trim().slice(0, 160) || 'Untitled window';
      const preview = captureWindowPreview(source);
      choices.set(id, { sourceID: source.id, title, sourceName: String(source.name ?? ''), ownerUserID });
      options.push({ id, title, ...(preview ? { preview } : {}) });
    }
    publish({ phase: state.phase, ownerUserID, sources: options });
    return options;
  }
  async function runStart({ ownerUserID, sourceID, consentConfirmed, includeMicrophone = false, highlightClicks = true,
    meeting, continuation, participantsConfirmed, recordingID, resumeRecordingID, resumeOccurrenceKey, resumeTakeID } = {}) {
    owner(ownerUserID);
    check(consentConfirmed === true, 'Confirm that you have permission to record this window.');
    check(!isActive(), 'A window recording is already active.');
    check(typeof includeMicrophone === 'boolean', 'Choose whether to include the microphone.');
    check(typeof highlightClicks === 'boolean', 'Choose whether to highlight clicks.');
    const linked=continuation!==undefined;
    check(linked === Boolean(meeting) && (!linked || (participantsConfirmed===true
      && /^[a-f0-9]{64}$/.test(continuation?.eventID??'')
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(continuation?.claimID??'')
      && meeting?.manual!==true && typeof meeting?.calendar?.calendar_id==='string'
      && typeof meeting?.calendar?.event_id==='string')), 'A verified calendar meeting and consent are required for local continuation.');
    const selected = choices.get(sourceID);
    choices.clear();
    publish({ phase: state.phase, ownerUserID, sources: [] });
    check(selected && selected.ownerUserID === ownerUserID && catalogOwner === ownerUserID, 'Refresh the window list and choose a window.');
    const capture = { ownerUserID, controller: new AbortController(), handle: null, title: selected.title,
      ...(linked?{meeting,continuation}:{}) };
    active = capture;
    publish({ phase: 'starting', ownerUserID, title: capture.title });
    try {
      const matches = (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } }))
        .filter(source => source?.id === selected.sourceID && String(source.name ?? '') === selected.sourceName);
      check(active === capture && current(capture), 'The account changed while the window was being selected.');
      check(matches.length === 1, 'That window is no longer available. Refresh the window list.');
      const match = WINDOW_SOURCE.exec(matches[0].id);
      check(match, 'That window cannot be captured.');
      if (linked) {
        capture.hwnd = match[1];
        if (!await verifyLinkedSource(capture)) {
          capture.sourceError = 'Couldn’t verify this window is in the scheduled call. Choose the active call in Chrome or Edge, or make a separate local window recording.';
          throw Error(capture.sourceError);
        }
        check(active === capture && current(capture), 'The account changed while the window was being selected.');
      }
      const recordingOptions = {
        ownerUserID, hwnd: match[1], manual: true, title: capture.title, sourceName: selected.sourceName,
        meeting: meeting ?? { manual: true },
        ...(recordingID?{recordingID}:{}),
        ...(resumeRecordingID?{resumeRecordingID,resumeOccurrenceKey,resumeTakeID}:{}),
        ...(continuation?{continuation,participantsConfirmed}:{}),
        systemAudio: true, microphone: includeMicrophone, highlightClicks, signal: capture.controller.signal,
        ...(linked ? {confirmSource:async()=>{
          if(active!==capture||!current(capture)) return false;
          const verified=await verifyLinkedSource(capture);
          return verified&&active===capture&&current(capture);
        }} : {}),
      };
      if (!linked) capture.recordingOptions = recordingOptions;
      const handle = await recorder.start(recordingOptions);
      if (active !== capture || !current(capture)) {
        try { await recorder.stop(handle); } catch {}
        throw Error('The account changed while the recording was starting.');
      }
      capture.handle = handle;
      publish({ phase: 'capturing', ownerUserID, title: capture.title, ...drawingState(), ...(capture.recordingOptions && recorder.discard ? { canRestart: true } : {}) });
      if (linked) watchLinkedSource(capture);
      return true;
    } catch (error) {
      if (active === capture) {
        active = null;
        publish({ phase: 'failed', ownerUserID, message: capture.sourceError ?? 'The window recording could not start.' });
      }
      if(linked) { try { await onFinished({ ownerUserID, continuation, stopReason:'capture_failed' }); } catch {} }
      throw error;
    }
  }
  function start(args) {
    const operation = runStart(args);
    const tracked = operation.finally(() => { if (pendingStart === tracked) pendingStart = null; });
    pendingStart = tracked;
    return tracked;
  }
  function restart(ownerUserID) {
    owner(ownerUserID);
    const capture = active;
    check(capture?.ownerUserID === ownerUserID && capture.recordingOptions && !capture.changingPause
      && ['capturing', 'paused'].includes(state.phase), 'This recording cannot be restarted.');
    const previous = capture.handle;
    capture.handle = null;
    publish({ phase: 'starting', ownerUserID, title: capture.title });
    const operation = (async () => {
      try {
        await recorder.discard(previous);
        check(active === capture && current(capture), 'The recording was cancelled.');
        const replacement = await recorder.start(capture.recordingOptions);
        if (active !== capture || !current(capture)) {
          await recorder.discard(replacement);
          throw Error('The recording was cancelled.');
        }
        capture.handle = replacement;
        publish({ phase: 'capturing', ownerUserID, title: capture.title, canRestart: true, ...drawingState() });
      } catch (error) {
        if (active === capture) {
          active = null;
          publish({ phase: 'failed', ownerUserID, message: 'Restart failed. Choose a window to record again.' });
        }
        throw error;
      }
    })();
    const tracked = operation.finally(() => { if (pendingStart === tracked) pendingStart = null; });
    pendingStart = tracked;
    return tracked;
  }
  function drawingState(drawing = false) {
    return typeof recorder.setDrawing === 'function' ? { drawing } : {};
  }
  async function setDrawing(ownerUserID, enabled) {
    owner(ownerUserID);
    const capture = active;
    check(typeof recorder.setDrawing === 'function' && typeof enabled === 'boolean', 'Drawing is unavailable.');
    check(capture?.handle && capture.ownerUserID === ownerUserID && state.phase === 'capturing' && !capture.changingPause,
      'Resume the window recording before drawing.');
    const show = drawing => {
      if (capture === active && current(capture) && state.phase === 'capturing') publish({ ...state, drawing });
    };
    show(await recorder.setDrawing(capture.handle, enabled, () => show(false)));
  }
  async function setPaused(ownerUserID, paused) {
    owner(ownerUserID);
    const capture = active;
    check(capture?.handle && capture.ownerUserID === ownerUserID && !capture.changingPause &&
      state.phase === (paused ? 'capturing' : 'paused'), 'The recording state changed.');
    capture.changingPause = true;
    try {
      if (!paused && capture.continuation) {
        check(await verifyLinkedSource(capture), 'The original call could not be verified. No recording resumed.');
        check(active === capture && current(capture), 'The recording state changed.');
      }
      await recorder.setPaused(capture.handle, paused);
      if (capture === active && current(capture))
        publish({ phase: paused ? 'paused' : 'capturing', ownerUserID, title: capture.title, ...drawingState(), ...(capture.recordingOptions && recorder.discard ? { canRestart: true } : {}) });
    } finally { capture.changingPause = false; }
  }
  async function stop(ownerUserID, stopReason='user_stopped') {
    check(['user_stopped','source_lost','permission_revoked','capture_failed','unknown'].includes(stopReason), 'Invalid recording stop reason.');
    if (pendingStop) {
      check(ownerUserID === pendingStopOwner, 'The recording belongs to another signed-in account.');
      return pendingStop;
    }
    const capture = active;
    if (!capture) return false;
    check(ownerUserID === capture.ownerUserID, 'The recording belongs to another signed-in account.');
    clearTimeout(capture.sourceCheck);
    if (!capture.handle) {
      capture.controller.abort();
      active = null;
      publish({ phase: 'cancelled', ownerUserID: capture.ownerUserID });
      if(capture.continuation) { try { await onFinished({ownerUserID,meeting:capture.meeting,continuation:capture.continuation,stopReason:'capture_failed'}); } catch {} }
      return true;
    }
    active = null;
    publish({ phase: 'saving', ownerUserID, title: capture.title });
    const operation = (async()=>{
      try {
        const recording=await recorder.stop(capture.handle);
        capture.controller.abort();
        publish({ phase: 'completed', ownerUserID, title: capture.title });
        if(capture.continuation) await onFinished({ownerUserID,meeting:capture.meeting,continuation:capture.continuation,recording,stopReason});
        return true;
      } catch (error) {
        capture.controller.abort();
        publish({ phase: 'failed', ownerUserID, message: 'The window recording could not be saved.' });
        if(capture.continuation) { try { await onFinished({ownerUserID,meeting:capture.meeting,continuation:capture.continuation,stopReason:'capture_failed'}); } catch {} }
        throw error;
      }
    })();
    const tracked = operation.finally(() => { if (pendingStop === tracked) { pendingStop = null; pendingStopOwner = null; } });
    pendingStop = tracked; pendingStopOwner = ownerUserID;
    return tracked;
  }
  function clearCatalog() { choices.clear(); catalogOwner = null; publish({ phase: state.phase }); }
  async function dispose() {
    if (active) await stop(active.ownerUserID).catch(()=>{});
    await Promise.allSettled([pendingStart,pendingStop].filter(Boolean));
  }
  function isActive() { return !!(active || pendingStart || pendingStop); }
  return { list, start, stop, restart, setPaused, setDrawing, dispose, clearCatalog, state: () => structuredClone(state), isActive };
}
