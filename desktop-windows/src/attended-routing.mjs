import { randomUUID } from 'node:crypto';
import { exactFeedMeeting, meetingRoomIdentity, parseMeetingURL } from './google-calendar.mjs';

const changed = () => Error('The meeting or its recording assignment changed.');
const roomOf = value => {
  const link = parseMeetingURL(value);
  return link && meetingRoomIdentity(link);
};

export function createAttendedRouting({auth, org, discover, settings, fetch: fetcher = globalThis.fetch, now = Date.now}) {
  const base = org?.meetingServiceURL?.replace(/\/$/, '');

  function checkOwner(owner) {
    const current = auth.getProfile();
    if (current?.userID !== owner.userID || current.email !== owner.email) throw changed();
  }
  async function ownerToken(owner) {
    checkOwner(owner);
    const token = await auth.getIdToken();
    checkOwner(owner);
    if (!token) throw changed();
    return token;
  }
  async function send(token, path, body) {
    const endpoint = base + '/calendar/desktop' + path;
    const response = await fetcher(endpoint, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: {Authorization: 'Bearer ' + token, Accept: 'application/json', ...(body && {'Content-Type':'application/json'})},
      ...(body && {body: JSON.stringify(body)})
    });
    if (!response.ok || response.redirected || (response.url && response.url !== endpoint)) throw changed();
    return response.json();
  }
  async function request(owner, path, body) {
    const token = await ownerToken(owner);
    checkOwner(owner);
    const result = await send(token, path, body);
    checkOwner(owner);
    return result;
  }

  async function resolve({url}) {
    const room = roomOf(url);
    const profile = auth.getProfile();
    if (!room || !profile?.userID || !base) return null;
    const owner = {...profile};
    async function inspect() {
      const config = settings();
      const time = now();
      const feed = await request(owner, '?local_entry=1&bot_first=1');
      if (!Array.isArray(feed.events) || !Array.isArray(feed.cloud_events)) throw changed();
      function relevant(event, link) {
        if (roomOf(link) !== room) return false;
        const start = Date.parse(event.start), end = Date.parse(event.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw changed();
        return start <= time + 30_000 && end > time;
      }
      if (feed.cloud_events.some(event => relevant(event, event.join_url))) return null;
      const events = feed.events.filter(event => relevant(event, event.join_url));
      if (events.length > 1 || config.calendarSource === 'outlook') return null;
      const snapshot = owner.calendarConnected
        ? await discover({auth, selection: config.selection, now: new Date(time), fetch: fetcher, signal: AbortSignal.timeout(8000)})
        : {ownerUserID: owner.userID, meetings: []};
      checkOwner(owner);
      if (snapshot.ownerUserID !== owner.userID) throw changed();
      const matches = snapshot.meetings.filter(meeting => relevant(meeting, meeting.joinURL));
      if (!events.length) return matches.length ? null : {meeting:null, event:null};
      const event = events[0];
      // Only an explicit manual override can take a cloud-capable room locally.
      const manual = event.manual_desktop === true && event.desktop_entry_required === true;
      if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(event.id) || event.capture_provider !== 'desktop'
          || (event.status !== 'scheduled' && !(manual && event.status === 'awaiting_consent'))
          || event.cloud_owns_entry || event.entry_blocked || event.desktop_entry_claimed || event.continuation_status === 'begun'
          || event.desktop_local_first || ((event.desktop_entry_required || event.manual_desktop) && !manual)
          || (!event.desktop_entry_required && feed.desktop_claims !== true)
          || !exactFeedMeeting(event, {meetings:matches})) return null;
      return {event, meeting:matches[0], manual};
    }
    const route = await inspect();
    if (!route) return null;
    const {event, meeting} = route;
    const claimID = randomUUID();
    let claimToken = null;
    async function claim(action, expected) {
      if (action !== 'release') checkOwner(owner);
      const endpoint = event.desktop_entry_required ? 'entry' : 'claim';
      const result = await send(claimToken, '/' + event.id + '/' + endpoint, {action, claim_id:claimID, recording_enabled_by_user:true});
      if (action !== 'release') checkOwner(owner);
      if (result.status !== expected) throw changed();
    }
    async function state(status, stopReason) {
      if (!event) return;
      const result = await request(owner, '/' + event.id + '/state', {state:status, recording_enabled_by_user:true,
        ...(event.desktop_entry_required && {entry_id:claimID}),
        ...(stopReason && {stop_reason:stopReason})});
      if (result.status !== status) throw changed();
    }
    return {
      meeting,
      requiresConfirmation: route.manual === true,
      async begin(permitted = () => true) {
        const fresh = await inspect();
        if (!permitted() || !fresh || fresh.event?.id !== event?.id || fresh.manual !== route.manual
            || fresh.event?.desktop_entry_required !== event?.desktop_entry_required) throw changed();
        if (!event) return;
        const token = await ownerToken(owner);
        if (!permitted()) throw changed();
        claimToken = token;
        await claim('reserve', 'reserved');
        if (!permitted()) throw changed();
        await claim('begin', 'begun');
      },
      started() {
        claimToken = null;
        return state('recording');
      },
      end: ({recording, stopReason}) => state(recording ? 'completed' : 'failed', stopReason || 'unknown'),
      async release() {
        if (!claimToken) return;
        // A reserve or begin response can arrive after the owner has signed out.
        // Retire that specific attempt on its original service with its original token.
        try { await claim('release', 'released'); }
        finally { claimToken = null; }
      }
    };
  }
  return {resolve};
}
