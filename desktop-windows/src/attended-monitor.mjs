import { meetingRoomIdentity, parseMeetingURL } from './google-calendar.mjs';

const COUNTDOWN_SECONDS = 5;
const labels = { google_meet: 'Google Meet', zoom: 'Zoom', teams: 'Microsoft Teams' };
const same = (a,b) => a?.state === 'attended_call' && b?.state === 'attended_call' &&
  a.room === b.room && a.hwnd === b.hwnd && a.pid === b.pid && a.processStart === b.processStart;

// The native observer only returns a source when exactly one supported window
// exposes a live call. Keep elapsed time only while its card is actually visible.
export function createAttendedMonitor({ discover, prompt, context, resolve, start,
  microphonePreference = () => undefined, now = () => performance.now() }) {
  let offer = null, pending = false, disposed = false, epoch = 0, observedRoom = null;
  const suppressed = new Map();
  let retry=null, observedAt=0, observedContext=null;
  function dismiss() {
    epoch++;
    offer = null;
    prompt.close();
  }
  function suppress(card) {
    suppressed.set(card.key, now() + 8 * 60 * 60_000);
    dismiss();
  }
  function valid(card) {
    return !disposed && offer === card && context() === card.context;
  }
  async function accept(card, clicked=false, microphone=card.microphone) {
    const permitted = () => valid(card) && (clicked || prompt.isVisible());
    if (!permitted() || card.starting) return;
    card.starting = true;
    card.failed = false;
    try {
      if (!same(card.call, await discover()) || !permitted()) return;
      await start(card.call, card.route, permitted, microphone === true);
    } catch (error) {
      if (error?.code === 'microphone_unavailable' && microphone === true && valid(card) && prompt.microphoneUnavailable?.()) {
        card.failed = true;
        return;
      }
      throw error;
    } finally {
      card.starting = false;
      if (offer === card && !card.failed) suppress(card);
    }
  }
  async function poll() {
    if (pending || disposed || offer?.starting) return;
    pending = true;
    const generation = epoch;
    try {
      const current = context();
      if (!current) { observedRoom = null; if (offer) dismiss(); return; }
      const call = await discover();
      if (disposed || generation !== epoch || context() !== current) return;
      const link = call?.state === 'attended_call' && parseMeetingURL(call.room);
      observedRoom = link ? meetingRoomIdentity(link) : null;
      observedAt = now();
      observedContext = current;
      if (!link) { if (offer) dismiss(); return; }
      const key = current + '\0' + observedRoom;
      for (const [id,until] of suppressed) if (now() >= until) suppressed.delete(id);
      if (offer && (!same(offer.call,call) || offer.context !== current)) dismiss();
      if (suppressed.has(key)) return;
      if (!offer) {
        const version = epoch;
        if (retry?.key === key && now()<retry.at) return;
        retry={key, at:now()+15_000};
        const route = await resolve(call);
        if (!route || disposed || epoch !== version || context() !== current) return;
        retry=null;
        // Manual calendar overrides must wait for the participant's audio choice.
        const preference = route.requiresConfirmation ? undefined : microphonePreference();
        const card = { call, route, context:current, key, microphone:typeof preference === 'boolean' ? preference : undefined,
          seconds:COUNTDOWN_SECONDS, last:now() };
        offer = card;
        await prompt.show({platform:labels[link.platform],seconds:card.seconds,microphone:card.microphone,
          deliverToAttendees:route.deliverToAttendees === true,
          onSkip:()=>{ if (offer === card) suppress(card); },
          onRecord:microphone=>void accept(card,true,microphone).catch(()=>{})});
        if (valid(card)) card.last = now();
        return;
      }
      const card = offer;
      if (!prompt.isVisible()) { suppress(card); return; }
      if (card.failed || typeof card.microphone !== 'boolean') return;
      const elapsed = now() - card.last;
      if (elapsed < 0 || elapsed > 3000) { card.seconds=COUNTDOWN_SECONDS; card.last=now(); }
      else if (elapsed >= 1000) { const spent=Math.floor(elapsed/1000); card.seconds=Math.max(0,card.seconds-spent); card.last+=spent*1000; }
      prompt.update(card.seconds);
      if (card.seconds === 0) await accept(card);
    } catch { observedRoom=null; if (offer) dismiss(); }
    finally { pending = false; }
  }
  function blocks(url) {
    const link=parseMeetingURL(url), current=context();
    if (!link || !current) return false;
    const room=meetingRoomIdentity(link);
    return observedRoom === room || (suppressed.get(current+'\0'+room) ?? 0)>now();
  }
  function isAttending(url) {
    const link = parseMeetingURL(url);
    return Boolean(link && observedContext && context() === observedContext && observedRoom === meetingRoomIdentity(link)
      && now() - observedAt <= 3000);
  }
  return {poll, blocks, isAttending, reset:()=>{observedRoom=null;dismiss();},
    dispose:()=>{disposed=true;dismiss();prompt.dispose();}};
}

export { same as sameAttendedCall };
