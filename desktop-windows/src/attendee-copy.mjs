import { openAsBlob } from 'node:fs';

const retryInterval = 5 * 60_000;
const terminal = new Set(['delivered', 'partially_delivered', 'no_verified_attendees', 'attendance_unavailable', 'unsupported']);
const videoType = 'video/mp4';

function uploadURL(value) {
  const url = new URL(value);
  const one = key => url.searchParams.getAll(key).length === 1;
  if (url.protocol !== 'https:' || url.host !== 'storage.googleapis.com' || url.username || url.password || url.hash
    || !/^\/upload\/storage\/v1\/b\/[a-z\d._-]+\/o$/.test(url.pathname)
    || !one('uploadType') || url.searchParams.get('uploadType') !== 'resumable' || !one('upload_id') || !url.searchParams.get('upload_id'))
    throw Error('Invalid recording upload destination.');
  return url.href;
}

export function createAttendeeCopyDelivery({auth, store, serviceURL, fetch: fetcher = globalThis.fetch, now = Date.now, onState = () => {}}) {
  const endpoint = serviceURL.replace(/\/$/, '') + '/calendar/attendee-copy';
  if (new URL(endpoint).protocol !== 'https:') throw Error('Recording delivery requires HTTPS.');
  let running, controller, activeOwner, activeRecording, disposed = false;
  const unsubscribe = auth.onStateChange(() => {
    const owner = auth.getProfile();
    if (activeOwner && (owner?.userID !== activeOwner.userID || owner?.email !== activeOwner.email)) controller?.abort();
  });

  async function send(owner, copy, signal) {
    const ownerUserID = owner.userID;
    const current = () => !signal.aborted && auth.getProfile()?.userID === ownerUserID && auth.getProfile()?.email === owner.email;
    const assertCurrent = () => { if (!current()) throw Error('The recording owner changed.'); };
    const {recordingID, id, calendar} = copy;
    if (!/^[0-9a-f]{32}$/.test(id)) return;
    const file = store.getTakePath({ownerUserID, id:recordingID, takeID:id});
    if (!file) return;
    const recording_id = id.replace(/^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/, '$1-$2-$3-$4-$5');
    async function post(action, fields = {}) {
      assertCurrent();
      const token = await auth.getIdToken();
      assertCurrent();
      if (!token) throw Error('Sign in to deliver the recording.');
      const response = await fetcher(endpoint, {method:'POST', redirect:'error',
        headers:{Authorization:`Bearer ${token}`, 'Content-Type':'application/json'},
        body:JSON.stringify({action, recording_id, calendar, ...fields}),
        signal:AbortSignal.any([signal, AbortSignal.timeout(90_000)])});
      assertCurrent();
      if (!response.ok || response.redirected || (response.url && response.url !== endpoint))
        throw Error('Recording delivery service is unavailable.');
      return response.json();
    }

    let result;
    try {
      const video = await openAsBlob(file, {type:videoType});
      if (!video.size) throw Error('Recording is empty.');
      let response = await post('prepare', {size:video.size, content_type:videoType});
      if (response.status === 'upload_required') {
        assertCurrent();
        const upload = await fetcher(uploadURL(response.upload_url), {method:'PUT', redirect:'error',
          headers:{'Content-Type':videoType, 'Content-Length':String(video.size)}, body:video,
          signal:AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)])});
        if (!upload.ok || upload.redirected) throw Error('Recording upload did not finish.');
        response = await post('complete');
      } else if (response.status === 'uploaded') response = await post('complete');
      if (!terminal.has(response.status)) throw Error('Recording delivery returned an invalid receipt.');
      const sent = response.status === 'delivered' || response.status === 'partially_delivered';
      if (sent && (!Number.isSafeInteger(response.delivered_count) || response.delivered_count < 1))
        throw Error('Recording delivery did not confirm recipients.');
      result = {status:response.status, retryAt:null, deliveredCount:sent ? response.delivered_count : null,
        unresolvedCount:Number.isSafeInteger(response.unresolved_count) ? response.unresolved_count : null};
      if (response.retryable === true) {
        const delay = Number.isSafeInteger(response.retry_after_seconds)
          ? Math.max(60, Math.min(3600, response.retry_after_seconds)) * 1000 : retryInterval;
        result = {...result, status:sent ? response.status : 'failed', retryAt:now() + delay};
      }
    } catch {
      result = {status:copy.deliveredCount ? copy.status : 'failed', retryAt:now() + retryInterval};
    }
    if (current()) {
      await store.saveAttendeeCopy({ownerUserID, recordingID, id, result});
      if (current()) onState();
    }
  }

  function resume() {
    if (running) return running;
    const owner = auth.getProfile();
    if (disposed || !owner?.userID) return Promise.resolve();
    const copies = store.listAttendeeCopies(owner.userID).filter(copy => copy.retryAt != null && copy.retryAt <= now());
    if (!copies.length) return Promise.resolve();
    const {signal} = controller = new AbortController();
    activeOwner = owner;
    running = (async () => {
      for (const copy of copies) {
        if (signal.aborted) break;
        activeRecording = copy.recordingID;
        await store.withRecordingLock({ownerUserID:owner.userID, id:copy.recordingID}, () => send(owner, copy, signal)).catch(() => {});
      }
    })().finally(() => { running = null; controller = null; activeOwner = null; activeRecording = null; });
    return running;
  }

  function cancel(recordingID) {
    if (!recordingID || activeRecording === recordingID) controller?.abort();
  }
  function dispose() { disposed = true; cancel(); unsubscribe?.(); }
  return {resume, cancel, dispose};
}
