"""Guest UI adapters. Selector evidence: Vexa f1a62fbb (see README).

No sign-in, CAPTCHA solving, stealth plugins, or anti-bot evasion.
A lobby leave button alone is deliberately NOT Meet admission evidence.
"""
import asyncio
import json
import os
import re
import time
from urllib.parse import urlsplit
from policy import PROVIDER_ACTION_CODES, admission_decision, departure_decision, meeting_url
try:
    from playwright.async_api import Error as PlaywrightError, TimeoutError as PlaywrightTimeoutError
except ImportError:  # Pure unit tests do not install Chromium/Playwright.
    class PlaywrightError(Exception):
        pass

    PlaywrightTimeoutError = TimeoutError

REQUEST_DENIED = re.compile(r"denied your request|request to join was denied|weren[’']t allowed to join|not allowed to join|you were denied|you can[’']t join this video call", re.I)
HARD_ENTRY_DENIED = re.compile(r"access denied|entry denied|unable to join|meeting not found|invalid meeting|meeting link is invalid|meeting link expired", re.I)
DENIED = re.compile(REQUEST_DENIED.pattern + '|' + HARD_ENTRY_DENIED.pattern, re.I)
BLOCK_PATTERNS = {
    'provider_automation_blocked': re.compile(
        r"automated bots aren[’']t allowed|must use zoom rtms|detected you may be a bot", re.I),
    'provider_sign_in_required': re.compile(
        r"sign in to join|sign in to (?:this|the) meeting|you need to sign in", re.I),
    'provider_verification_required': re.compile(
        r"verify you are human|verify that you|complete the captcha", re.I),
}
BLOCKED = re.compile('|'.join(pattern.pattern for pattern in BLOCK_PATTERNS.values()), re.I)
WAITING = {
    'meet': re.compile(r"asking to be let in|join the call when someone lets you|waiting for the host to let you|please wait until a meeting host", re.I),
    'teams': re.compile(r"someone will let you in|you[’']re in the lobby|waiting for someone to let you|waiting to be admitted|wait for someone to admit", re.I),
    'zoom': re.compile(r"please wait.*host|waiting for the host to start|waiting room|we[’']ve let them know", re.I),
}
REMOVED = re.compile(r"you(?:[’']ve been| have been| were) removed|removed from (?:the |this )?(?:meeting|call)", re.I)
ENDED = re.compile(REMOVED.pattern + r"|meeting (?:has )?ended|call (?:has )?ended|"
                   r"you(?:[’']ve| have)? left (?:the |this )?(?:meeting|call)|"
                   r"ended by (?:the )?host|host ended (?:the |this )?(?:meeting|call)", re.I)
END_NOTICE = re.compile(r"^(?:(?:the |this )?(?:meeting|call) (?:has )?ended(?: by (?:the )?host)?|"
                        r"(?:the |this )?(?:meeting|call) was ended by (?:the )?host|"
                        r"(?:the )?host ended (?:the |this )?(?:meeting|call)|"
                        r"you(?:[’']ve| have)? left (?:the |this )?(?:meeting|call))[.!]?$", re.I)
REMOVAL_NOTICE = re.compile(r"^you(?:[’']ve been| have been| were) removed(?: from (?:the |this )?(?:meeting|call))?[.!]?$", re.I)

CONTROL_TEXT = """(body, captionRoots) => {
    if (body.closest(captionRoots)) return '';
    if (!body.querySelector(captionRoots)) return body.innerText;

    const walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
            if (node.nodeType === Node.ELEMENT_NODE) {
                return node.matches(captionRoots) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
            }
            return NodeFilter.FILTER_ACCEPT;
        }
    });
    const range = document.createRange();
    const rendered = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const value = node.textContent.trim();
        if (!value || getComputedStyle(node.parentElement).visibility !== 'visible') continue;
        range.selectNodeContents(node);
        if (range.getClientRects().length) rendered.push(value);
    }
    return rendered.join(' ');
}"""


def transient_document_error(error, *, allow_timeout=False):
    return (allow_timeout and isinstance(error, PlaywrightTimeoutError)) or any(message in str(error).lower() for message in (
        'execution context was destroyed',
        'cannot find context with specified id',
        'frame was detached',
        'frame has been detached',
        'frame got detached',
        'execution context is not available in detached frame',
    ))


async def visible(page, selectors):
    for frame in page.frames:
        for selector in selectors:
            for element in await frame.locator(selector).all():
                if await element.is_visible():
                    return True
    return False


async def click_first(page, selectors):
    for frame in page.frames:
        for selector in selectors:
            for element in await frame.locator(selector).all():
                if await element.is_visible() and await element.is_enabled():
                    await element.click(timeout=2000)
                    return True
    return False


async def click_named_button(page, names, *, before_click=None):
    for frame in page.frames:
        for name in names:
            choices = [(frame.get_by_role('button', name=name, exact=True), False),
                       (frame.get_by_role('button').filter(has=frame.get_by_text(name, exact=True)), True)]
            for buttons, needs_visible_label in choices:
                matches = []
                for element in await buttons.all():
                    if not await element.is_visible() or not await element.is_enabled():
                        continue
                    if needs_visible_label and not any([
                            await label.is_visible() for label in await element.get_by_text(name, exact=True).all()]):
                        continue
                    matches.append(element)
                if len(matches) > 1:
                    return False
                if matches:
                    if before_click:
                        await before_click()
                    await matches[0].click(timeout=2000)
                    return True
    return False


async def fill_first(page, selectors, value):
    for frame in page.frames:
        for selector in selectors:
            for element in await frame.locator(selector).all():
                if await element.is_visible() and await element.is_editable():
                    await element.fill(value, timeout=2000)
                    return True
    return False


def caption_roots():
    from browser_captions import SELECTORS
    return ','.join(config['root'] for config in SELECTORS.values())


async def body_text(page, *, ignore_captions=False, retry_transient=False):
    texts = []
    for frame in page.frames:
        try:
            body = frame.locator('body')
            if ignore_captions:
                texts.append(await body.evaluate(CONTROL_TEXT, caption_roots(), timeout=1500))
            else:
                texts.append(await body.inner_text(timeout=1500))
        except (PlaywrightError, PlaywrightTimeoutError) as error:
            if retry_transient and not texts and transient_document_error(error, allow_timeout=True):
                raise
        except Exception:
            pass
    return '\n'.join(texts)


async def notes_consent_gate(page):
    for frame in page.frames:
        for dialog in await frame.locator('[role="dialog"], [role="alertdialog"]').all():
            if await dialog.is_visible():
                text = await dialog.evaluate(CONTROL_TEXT, caption_roots(), timeout=1500)
                if re.search(r'take notes for me|taking notes', ' '.join(text.split()), re.I):
                    return True
    return False


async def terminal_notice(page, body, pattern):
    # Whole-screen status text or a visible, dedicated heading/notice is
    # stronger evidence than a fragment in chat or a stale notification.
    if pattern.fullmatch(' '.join(body.split())):
        return True
    for frame in page.frames:
        candidates = frame.locator('h1, h2, h3, [role="heading"], [role="alert"], [role="alertdialog"]')
        try:
            for element in await candidates.all():
                if not await element.is_visible():
                    continue
                text = await element.evaluate(CONTROL_TEXT, caption_roots(), timeout=1500)
                if pattern.fullmatch(' '.join(text.split())):
                    return True
        except (PlaywrightError, PlaywrightTimeoutError):
            # A document that disappeared is no evidence of an orderly end.
            continue
    return False


async def observe(page, provider, for_entry=False):
    if for_entry and provider == 'meet' and urlsplit(page.url).hostname == 'accounts.google.com':
        return dict(blocked=True, block_reason='provider_sign_in_required')
    text = ' '.join((await body_text(page, ignore_captions=True, retry_transient=for_entry and provider == 'meet')).split())
    host = urlsplit(page.url).hostname or ''
    if host in {'accounts.google.com', 'login.microsoftonline.com', 'login.live.com'}:
        block_reason = 'provider_sign_in_required'
    else:
        block_reason = next((code for code, pattern in BLOCK_PATTERNS.items() if pattern.search(text)), None)
    captcha_selectors = ['iframe[src*="recaptcha"][title*="challenge" i]',
                         'iframe[title*="recaptcha" i][title*="challenge" i]',
                         'iframe[src*="recaptcha"][src*="/bframe"]', '#recaptcha-anchor',
                         'iframe[src*="hcaptcha"]', '#captcha']
    # Meet displays a passive reCAPTCHA branding iframe on normal prejoin pages.
    # A visible checkbox or challenge still requires human verification.
    if provider != 'meet':
        captcha_selectors.append('iframe[title*="reCAPTCHA"]')
    selectors = {
        'meet': ['[data-participant-id]', '[data-self-name]', 'button[aria-label*="Present now"]', 'button[aria-label*="Share screen"]'],
        'teams': ['button#hangup-button', 'button[data-tid="hangup-main-btn"]'],
        'zoom': ['.meeting-app button[aria-label="Leave"]', '#wc-container button[aria-label="Leave"]'],
    }
    entry_denial_kind = None
    if provider == 'meet':
        if ENDED.search(text) or HARD_ENTRY_DENIED.search(text):
            entry_denial_kind = 'terminal'
        elif REQUEST_DENIED.search(text):
            entry_denial_kind = 'request'
    denied = bool(DENIED.search(text))
    blocked = block_reason is not None
    gate = False
    try:
        if not block_reason and await visible(page, captcha_selectors):
            block_reason = 'provider_verification_required'
        blocked = block_reason is not None
        gate = await notes_consent_gate(page)
        if gate and not block_reason:
            block_reason = 'provider_notes_consent_required'
        in_call = await visible(page, selectors[provider])
    except (PlaywrightError, PlaywrightTimeoutError) as error:
        # A failed read must not erase a refusal or human-action requirement
        # already seen on this document.
        if (not for_entry or provider != 'meet' or not transient_document_error(error, allow_timeout=True)
                or not (denied or entry_denial_kind == 'terminal' or block_reason or gate)):
            raise
        if denied:
            entry_denial_kind = 'terminal'
        in_call = False
    waiting = bool(WAITING[provider].search(text))
    state = dict(denied=denied, blocked=blocked, consent_gate=gate, block_reason=block_reason,
                 waiting=waiting, in_call=in_call, entry_denial_kind=entry_denial_kind)
    if not for_entry and not (denied or blocked or gate) and (ended := ENDED.search(text)):
        state['end_phrase'] = ' '.join(ended.group(0).lower().split())[:40]
        removed = bool(REMOVED.search(text))
        state['removal_notice'] = removed and (not in_call or await terminal_notice(page, text, REMOVAL_NOTICE))
        state['end_notice'] = (not removed and not in_call and not waiting and
                               await terminal_notice(page, text, END_NOTICE))
    return state


PARTICIPANT_COUNT = """() => {
    const ids = new Set();
    for (const tile of document.querySelectorAll('[data-participant-id]')) {
        ids.add(tile.getAttribute('data-participant-id'));
    }
    // The People control carries the full count even when tiles are not drawn.
    let listed = 0;
    for (const button of document.querySelectorAll('button')) {
        const label = (button.getAttribute('aria-label') || '') + ' ' + (button.textContent || '');
        if (!/people/i.test(label)) continue;
        const number = /\\d+/.exec(label);
        if (number) listed = Math.max(listed, parseInt(number[0], 10));
    }
    return [ids.size, listed];
}"""


async def participant_count(page, provider):
    """People in the call including this recorder, or None when unknown.

    Two independent readings are combined by taking the larger, so a layout
    that hides one of them can only make the recorder stay, never leave.
    """
    if provider != 'meet':
        return None
    try:
        values = await page.evaluate(PARTICIPANT_COUNT)
    except Exception:
        return None
    if (not isinstance(values, list) or not values
            or any(isinstance(value, bool) or not isinstance(value, int) or value < 0 for value in values)):
        return None
    return max(values) or None


async def prepare_and_join(page, p, callback, stopped, diagnostic=None, *, authenticated_google=False,
                           join_not_before=None, authorize_entry=None):
    provider = p['provider']
    if authorize_entry:
        await authorize_entry()
    await callback('requesting_entry')
    started = time.monotonic()
    try:
        # A committed document is enough to inspect the guest UI. Long-loading
        # provider assets must not suppress evidence from the live partial page.
        await page.goto(p['meeting_url'], wait_until='commit',
                        timeout=min(15000, p['admission_timeout_seconds'] * 1000))
    except PlaywrightTimeoutError:
        # Inspect this same page; never navigate/rejoin again on a timeout.
        pass
    if diagnostic:
        await diagnostic(page, 'navigation')
    last_diagnostic = time.monotonic()
    clicked_join = False
    last_status = 'requesting_entry'

    async def entry_observation():
        while not stopped():
            if provider == 'meet' and (urlsplit(page.url).hostname or '').lower() == 'workspace.google.com':
                raise RuntimeError('join_page_unavailable')
            try:
                return await observe(page, provider, True)
            except (PlaywrightError, PlaywrightTimeoutError) as error:
                # Guest pages may replace their document while we inspect it.
                # Retry only reads on this page, never navigation or join actions.
                if provider not in {'teams', 'meet'} or not transient_document_error(error, allow_timeout=provider == 'meet'):
                    raise
                remaining = started + p['admission_timeout_seconds'] - time.monotonic()
                if remaining <= 0:
                    return {}
                if os.environ.get('BOT_DIAGNOSTICS') == '1':
                    print(json.dumps({'status': 'join_observation_retry',
                                      'detail': 'navigation_in_progress'}), flush=True)
                await page.wait_for_timeout(min(1000, remaining * 1000))
                if time.monotonic() - started >= p['admission_timeout_seconds']:
                    return {}
        raise RuntimeError('execution_stopped')

    def entry_verdict(state):
        if state.get('entry_denial_kind') == 'terminal':
            return 'denied'
        return admission_decision(**{key: value for key, value in state.items() if key != 'entry_denial_kind'},
                                  elapsed=time.monotonic()-started, timeout=p['admission_timeout_seconds'])

    def same_meet_room():
        try:
            return meeting_url('meet', page.url) == meeting_url('meet', p['meeting_url'])
        except (ValueError, TypeError, AttributeError):
            return False

    async def confirm_after_denial():
        # Meet can briefly display a rejected request before a concurrent
        # admission arrives. Only observe the original request; never rejoin.
        deadline = min(started + p['admission_timeout_seconds'], time.monotonic() + 5)
        consecutive = 0
        if not same_meet_room() or deadline <= time.monotonic():
            raise RuntimeError('denied')
        try:
            async with asyncio.timeout(deadline - time.monotonic()):
                while time.monotonic() < deadline:
                    await page.wait_for_timeout(min(1000, (deadline - time.monotonic()) * 1000))
                    if stopped():
                        raise RuntimeError('execution_stopped')
                    if time.monotonic() >= deadline or not same_meet_room():
                        break
                    state = await entry_observation()
                    if time.monotonic() >= deadline or not same_meet_room():
                        break
                    verdict = entry_verdict(state)
                    if (state.get('blocked') or state.get('consent_gate')
                            or state.get('entry_denial_kind') == 'terminal'
                            or verdict == 'admission_timeout'):
                        raise RuntimeError(verdict)
                    consecutive = consecutive + 1 if verdict == 'joined' else 0
                    if consecutive == 2:
                        await authorize_entry()
                        if stopped():
                            raise RuntimeError('execution_stopped')
                        if time.monotonic() >= deadline or not same_meet_room():
                            break
                        return
        except TimeoutError:
            pass
        raise RuntimeError('denied')

    while not stopped():
        if diagnostic and time.monotonic() - last_diagnostic >= 15:
            await diagnostic(page, 'waiting')
            last_diagnostic = time.monotonic()
        state = await entry_observation()
        verdict = entry_verdict(state)
        if verdict == 'joined':
            # Two successive positive observations reduce transient DOM false admission.
            await page.wait_for_timeout(1000)
            state = await entry_observation()
            verdict = entry_verdict(state)
            if verdict == 'joined':
                if authorize_entry:
                    await authorize_entry()
                await callback('joined')
                return
        if (verdict == 'denied' and provider == 'meet' and clicked_join and authorize_entry
                and state.get('entry_denial_kind') == 'request'
                and not state.get('blocked') and not state.get('consent_gate')):
            await confirm_after_denial()
            await callback('joined')
            return
        if verdict in {'denied', 'human_action_required', 'admission_timeout', *PROVIDER_ACTION_CODES}:
            if verdict == 'admission_timeout' and last_status != 'awaiting_admission':
                verdict = 'admission_unconfirmed' if clicked_join else 'join_not_available'
            raise RuntimeError(verdict)
        if verdict == 'awaiting_admission':
            if authorize_entry:
                await authorize_entry()
            if last_status != verdict:
                await callback(verdict)
                last_status = verdict
        elif not clicked_join and join_not_before is not None and time.monotonic() < join_not_before:
            # Started ahead of the meeting: hold on the entry page so the
            # recorder arrives at the start instead of minutes before it.
            pass
        elif not clicked_join:
            if provider == 'teams':
                await click_first(page, ['button:has-text("Continue on this browser")', 'button:has-text("Continue in this browser")', 'button:has-text("Continue without audio or video")', 'a:has-text("Continue on this browser")'])
                await fill_first(page, ['input[placeholder*="name" i]', 'input[data-tid="prejoin-display-name"]'], p['display_name'])
                await click_first(page, ['button[aria-label*="Turn off camera"]', 'button[aria-label*="Turn camera off"]', 'button[aria-label*="Mute microphone"]'])
                clicked_join = await click_first(page, ['button:has-text("Join now")', 'button[data-tid="prejoin-join-button"]'])
            elif provider == 'meet':
                if not authenticated_google:
                    await fill_first(page, ['input[aria-label="Your name"]', 'input[placeholder*="name" i]', 'input[jsname][type="text"]'], p['display_name'])
                await click_first(page, ['button[aria-label*="Turn off microphone"]'])
                await click_first(page, ['button[aria-label*="Turn off camera"]'])
                # Meet's warning icons can also become part of the accessible name.
                clicked_join = await click_named_button(page, ['Ask to join', 'Join now'], before_click=authorize_entry)
            else:
                await click_first(page, ['button:has-text("Continue without microphone and camera")'])
                await fill_first(page, ['#input-for-name', '#inputname', 'input[placeholder="Your Name" i]'], p['display_name'])
                await click_first(page, ['#preview-audio-control-button[aria-label="Mute"]'])
                await click_first(page, ['#preview-video-control-button[aria-label="Stop Video"]'])
                clicked_join = await click_first(page, ['button.preview-join-button', '#joinBtn'])
        await page.wait_for_timeout(1000)
    raise RuntimeError('execution_stopped')


async def active_meet_controls(page, room):
    """Read the active call toolbar when a layout change hides all participant tiles."""
    try:
        if meeting_url('meet', page.url) != room:
            return False
        # Main document only. A lobby Leave button or a stale participant
        # count alone is insufficient, even after admission.
        async with asyncio.timeout(1.5):
            leave = page.locator('button[aria-label^="Leave call" i]:visible')
            people = page.locator('button[aria-label*="show everyone" i]:visible, button[aria-label*="people" i]:visible')
            return bool(await leave.count() and await people.count() and meeting_url('meet', page.url) == room)
    except (ValueError, PlaywrightError, TimeoutError):
        return False


async def monitor(page, provider, duration, stopped, ffmpeg, check_media=None, *,
                  silent_seconds=None, scheduled_end=None, report_silence=None, room=None):
    """Watch a recording until it should stop.

    silent_seconds() reports how long the captured audio has been quiet and
    scheduled_end is the monotonic time of the calendar end. With both, the
    recording follows the people: it continues past the end while there is
    sound and stops once the room is empty or quiet.
    """
    started = time.monotonic()
    missing_since = None
    others_seen = False
    alone_since = None
    last_presence_log = started
    ended_notice_logged = False
    silence_reported = False
    retry_after = 0
    last_heartbeat = started
    while not stopped() and time.monotonic() - started < duration:
        if ffmpeg.poll() is not None:
            raise RuntimeError('recorder_exited')
        if check_media is not None:
            check_media()
        state = await observe(page, provider)
        if state['blocked'] or state['denied'] or state['consent_gate'] or state.get('removal_notice'):
            raise RuntimeError('meeting_access_lost')
        if state.get('end_notice'):
            return 'meeting_ended'
        if state.get('end_phrase') and not ended_notice_logged:
            ended_notice_logged = True
            detail = 'still_in_call' if state['in_call'] else 'end_unconfirmed'
            print(json.dumps({'status': 'ended_notice_ignored', 'detail': detail,
                              'phrase': state['end_phrase']}), flush=True)
        connected = state['in_call'] and not state['waiting']
        if (not connected and provider == 'meet' and room and not state['waiting']
                and not state.get('end_phrase')):
            connected = await active_meet_controls(page, room)
        if connected:
            missing_since = None
        else:
            if missing_since is None:
                missing_since = time.monotonic()
            if time.monotonic() - missing_since > 30:
                raise RuntimeError('meeting_connection_lost')
        if silent_seconds is not None:
            count = await participant_count(page, provider) if connected else None
            checked = time.monotonic()
            if count is None or count < 1:
                alone_since = None
            elif count > 1:
                others_seen, alone_since = True, None
            elif alone_since is None:
                alone_since = checked
            quiet = silent_seconds()
            warning = quiet >= 90
            if (report_silence and checked >= retry_after and
                    (warning != silence_reported or checked - last_heartbeat >= 30)):
                last_heartbeat = checked
                try:
                    await report_silence(warning)
                    silence_reported = warning
                except RuntimeError:
                    # A status outage must not interrupt the recording.
                    retry_after = checked + 30
            past_end = scheduled_end is not None and checked >= scheduled_end
            if checked - last_presence_log >= 60:
                last_presence_log = checked
                # Counts only: never names, captions or page text.
                print(json.dumps({'status': 'presence', 'participants': count, 'others_seen': others_seen,
                                  'silent_seconds': int(quiet), 'past_end': past_end}), flush=True)
            if connected:
                leave = departure_decision(others_seen=others_seen, silent_seconds=quiet, past_end=past_end,
                                           alone_seconds=checked - alone_since if alone_since is not None else 0)
                if leave:
                    return leave
        if provider == 'zoom':
            # Join only the receiving browser audio; microphone stays muted.
            await click_first(page, ['button:has-text("Join Audio by Computer")', 'button:has-text("Join Audio by Computer Audio")'])
        await page.wait_for_timeout(2000)
    return 'execution_stopped' if stopped() else 'duration_limit'
