"""Calendar identity and recipient rules for Reel delivery."""
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from functools import partial
import gzip
import hashlib
import json
import math
from html import escape
import logging
import os
import re
import time
from threading import local
from unicodedata import category
from uuid import NAMESPACE_URL, UUID, uuid5

from reel_organization import (_safe_url, firebase_project, is_internal_email, notes_base_url, public_account_access,
                               require_current_team_session, trusted_origins)

if __package__:
    from .slack_recaps import SlackError, SlackRecaps
    from . import assistant, workspace
else:
    from slack_recaps import SlackError, SlackRecaps
    import assistant, workspace

logger = logging.getLogger(__name__)


class DeliveryError(Exception):
    status = 422


def timestamp(value):
    if not isinstance(value, str):
        raise DeliveryError('Missing occurrence time')
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            raise ValueError()
        return parsed.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
    except ValueError as exc:
        raise DeliveryError('Invalid occurrence time') from exc


def canonical_occurrence(event):
    uid = event.get('iCalUID')
    start = (event.get('originalStartTime') or event.get('start') or {}).get('dateTime')
    if not isinstance(uid, str) or not uid.strip():
        raise DeliveryError('Calendar occurrence has no iCalUID')
    return uid, timestamp(start)


def participant_emails(event):
    """Everyone invited, including people who declined (they still get the notes), but not rooms."""
    participants = [person for person in event.get('attendees') or []
                    if isinstance(person, dict) and person.get('resource') is not True]
    participants.append(event.get('organizer') or {})
    return ({str(person.get('email') or '').strip().lower() for person in participants} - {''}
            - {e for e in (str(p.get('email') or '').lower() for p in participants) if e.endswith('@resource.calendar.google.com')})


def notion_filing_allowed(owner, recipients=()):
    """Notion databases are readable by everyone with access to them, not just the people on a call,
    so a meeting is filed there only when an explicitly listed person was invited to it."""
    listed = {e.strip().lower() for e in os.getenv('NOTION_DELIVERY_OWNERS', '').split(',') if e.strip()}
    people = {owner.strip().lower(), *(str(r).strip().lower() for r in recipients)}
    return bool(listed & people)


def private_archive_only():
    return os.getenv('NOTION_PRIVATE_ARCHIVE_ONLY', '').strip().lower() == 'true'


def private_one_on_one_database(attendees, recipients):
    """Match only the complete, verified calendar roster to an approved private pair."""
    people = set(attendees)
    if len(people) != 2 or people != set(recipients) or not all(is_internal_email(e) for e in people):
        return None
    try:
        routes = json.loads(os.getenv('NOTION_PRIVATE_1ON1_ROUTES', '{}'))
        for pair, database_id in routes.items():
            if set(pair.split('|')) == people:
                if not isinstance(database_id, str) or not re.fullmatch(
                        r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}', database_id):
                    raise ValueError()
                return database_id
    except (AttributeError, ValueError) as exc:
        raise ProviderPending('Private 1:1 archive configuration is invalid') from exc
    return None


def internal_recipients(event):
    return sorted(email for email in participant_emails(event) if is_internal_email(email))


def _all_pages(method, **kwargs):
    result, token, seen = [], None, set()
    while True:
        args = dict(kwargs)
        if token:
            args['pageToken'] = token
        page = method(**args).execute()
        result.extend(page.get('items') or [])
        token = page.get('nextPageToken')
        if not token:
            return result
        if token in seen:
            raise DeliveryError('Invalid calendar pagination')
        seen.add(token)


LEGACY_OCCURRENCE_FIELD = 'legacy_occurrence_id'


def validate_calendar_reference(reference):
    if not isinstance(reference, dict):
        raise DeliveryError('Invalid calendar reference')
    allowed = {'calendar_id', 'event_id', 'ical_uid', 'occurrence_start', LEGACY_OCCURRENCE_FIELD}
    if set(reference) - allowed or any(value is not None and not isinstance(value, str) for value in reference.values()):
        raise DeliveryError('Invalid calendar reference')
    legacy = reference.get(LEGACY_OCCURRENCE_FIELD)
    if legacy is not None and (not re.fullmatch(r'[0-9a-f]{64}', legacy) or reference.get('event_id') or reference.get('ical_uid')):
        raise DeliveryError('Invalid legacy calendar identity')
    if not (reference.get('event_id') or reference.get('ical_uid') or legacy):
        raise DeliveryError('Calendar occurrence identity is incomplete')
    timestamp(reference.get('occurrence_start'))


def selected_calendar_ids(store, owner_email, owner_uid):
    key = 'calendar/' + hashlib.sha256(owner_email.encode()).hexdigest()
    state, _ = store.load(key)
    state = state or {}
    identity, config = state.get('identity') or {}, state.get('config') or {}
    bindings = {uid for uid in (identity.get('owner_uid'), config.get('owner_uid')) if uid}
    # An organisation-enrolled colleague's id comes from their company email (see calendar_meetings.org_placeholder_uid).
    enrolled = 'org-' + hashlib.sha256(owner_email.strip().lower().encode()).hexdigest()[:40]
    if bindings == {enrolled} and owner_uid and config.get('consent_basis') == 'organization':
        bindings = {owner_uid}
    if not owner_uid or bindings != {owner_uid} or identity.get('owner_email', owner_email) != owner_email:
        return ()
    ids = config.get('calendar_ids')
    if config.get('enabled') is not True or not isinstance(ids, list) or not 1 <= len(ids) <= 25:
        return ()
    if any(not isinstance(value, str) or not value or len(value) > 320 for value in ids):
        return ()
    return tuple(dict.fromkeys(ids))


def _calendar_unavailable(exc):
    status = getattr(getattr(exc, 'resp', None), 'status', None)
    if status != 403:
        return status in (401, 404, 410)
    transient = {'quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded'}
    return not any(isinstance(detail, dict) and detail.get('reason') in transient
                   for detail in (getattr(exc, 'error_details', None) or []))


def _calendar_candidates(service, calendar_id, event_id, uid, legacy, wanted):
    events = service.events()
    if legacy:
        anchor = datetime.fromisoformat(wanted.replace('Z', '+00:00'))
        return _all_pages(events.list, calendarId=calendar_id, singleEvents=True,
                          timeMin=timestamp((anchor - timedelta(hours=24)).isoformat()),
                          timeMax=timestamp((anchor + timedelta(hours=24)).isoformat()))
    candidates = []
    if event_id:
        try:
            candidates.append(events.get(calendarId=calendar_id, eventId=event_id).execute())
        except Exception as exc:
            if getattr(getattr(exc, 'resp', None), 'status', None) not in (404, 410):
                raise
    if uid:
        for event in _all_pages(events.list, calendarId=calendar_id, iCalUID=uid, singleEvents=False):
            if event.get('recurrence'):
                candidates.extend(_all_pages(events.instances, calendarId=calendar_id,
                                             eventId=event['id'], originalStart=wanted))
            else:
                candidates.append(event)
    return candidates


def resolve_occurrence(service, reference, calendar_ids, owner_email=None, *, with_calendar=False):
    """Resolve only an exact accessible event, never a title/time search."""
    validate_calendar_reference(reference)
    event_id, uid = reference.get('event_id'), reference.get('ical_uid')
    legacy = reference.get(LEGACY_OCCURRENCE_FIELD)
    if legacy and not owner_email:
        raise DeliveryError('Legacy calendar resolution requires the verified caller')
    wanted = timestamp(reference.get('occurrence_start'))
    primary_aliases = {'primary', owner_email}
    preferred = reference.get('calendar_id')
    calendars = [calendar_id for calendar_id in calendar_ids if not preferred or preferred == calendar_id
                 or {preferred, calendar_id} == primary_aliases]
    if not calendars:
        raise CalendarSelectionRequired('Select the meeting calendar before delivering notes')
    matches = {}
    readable = False
    for calendar_id in calendars:
        try:
            candidates = _calendar_candidates(service, calendar_id, event_id, uid, legacy, wanted)
        except Exception as exc:
            if _calendar_unavailable(exc):
                continue
            raise
        readable = True
        for event in candidates:
            if event.get('status') == 'cancelled' or event.get('attendeesOmitted'):
                continue
            if event_id and event.get('id') != event_id:
                continue
            try:
                identity = canonical_occurrence(event)
            except DeliveryError:
                continue
            if legacy:
                try:
                    actual_start = timestamp((event.get('start') or {}).get('dateTime'))
                except DeliveryError:
                    continue
                if actual_start != wanted or not event.get('id'):
                    continue
                aliases = primary_aliases if calendar_id in primary_aliases else {calendar_id}
                hashes = {hashlib.sha256(f'{alias}\0{event["id"]}\0{actual_start}'.encode()).hexdigest() for alias in aliases}
                if legacy not in hashes:
                    continue
            elif identity[1] != wanted or (uid and identity[0] != uid):
                continue
            # Different selected calendars can hold copies of the invitation.
            previous = matches.get(identity)
            if previous and participant_emails(previous[1]) != participant_emails(event):
                raise DeliveryError('Calendar copies disagree on invitees')
            matches.setdefault(identity, (calendar_id, event))
    if not readable:
        raise CalendarSelectionRequired('Restore access to the meeting calendar before delivering notes')
    if len(matches) != 1:
        raise DeliveryError('Calendar occurrence is unknown or ambiguous')
    match = next(iter(matches.values()))
    return match if with_calendar else match[1]


def calendar_service(owner_email):
    """Use the configured delegated service account as the verified caller."""
    import os
    from pathlib import Path
    from google.oauth2 import service_account
    from googleapiclient.discovery import build
    configured = os.getenv('GOOGLE_CALENDAR_CREDENTIALS', '').strip()
    if configured:
        paths = [Path(configured)]
    elif os.getenv('REEL_DELIVERY_PROVIDER', 'standalone').strip().lower() == 'canonical':
        from config import SERVICE_ACCOUNT_PATHS
        paths = SERVICE_ACCOUNT_PATHS
    else:
        paths = []
    for path in paths:
        if path.exists():
            credentials = service_account.Credentials.from_service_account_file(
                str(path), scopes=['https://www.googleapis.com/auth/calendar.readonly']
            ).with_subject(owner_email)
            from google_auth_httplib2 import AuthorizedHttp
            import httplib2
            return build('calendar', 'v3', http=AuthorizedHttp(credentials, http=httplib2.Http(timeout=30)), cache_discovery=False)
    raise DeliveryError('Calendar credentials are unavailable')


def verify_notion_page_identity(page, page_id, meeting_id=None):
    if page.get('archived') or page.get('in_trash') or str(page.get('id', '')).replace('-', '') != page_id.replace('-', ''):
        raise ProviderPending('Notion page readback failed; retry to verify')
    if meeting_id is not None:
        parts = ((page.get('properties') or {}).get('Meeting ID') or {}).get('rich_text') or []
        stored_id = ''.join(str(part.get('plain_text') or (part.get('text') or {}).get('content') or '') for part in parts)
        if stored_id != meeting_id:
            raise ProviderPending('Notion Meeting ID readback failed; retry to verify')


def verify_notion_transcript(notion, page_id, transcript, meeting_id=None):
    """Verify the complete inline transcript on the original, live page."""
    page = notion.get_page(page_id)
    verify_notion_page_identity(page, page_id, meeting_id)
    found = False
    chunks = []
    for block in notion.iter_blocks(page_id, max_pages=10):
        kind = block.get('type') or ''
        parts = (block.get(kind) or {}).get('rich_text') or []
        content = ''.join(str(part.get('plain_text') or (part.get('text') or {}).get('content') or '') for part in parts)
        if not found:
            found = kind == 'heading_2' and content.strip() == 'Transcript'
        elif kind.startswith('heading_'):
            break
        elif kind == 'paragraph':
            chunks.append(content)
    if not found or ''.join(chunks) != transcript:
        raise ProviderPending('Notion transcript readback failed; retry to verify')


_NOTE_HEADINGS = {
    'outcome', 'summary', 'overview', 'meeting summary', 'key points', 'highlights',
    'key takeaways', 'discussion points', 'decisions', 'decisions made', 'open questions',
    'questions', 'unresolved questions', 'action items', 'action item', 'actions',
    'next steps', 'follow-ups',
}
_NOTE_INLINE = re.compile(
    r'(?P<escaped>\\[\\`*_])|(?<!`)(?P<code>`+)(?P<literal>[^`]+)(?P=code)(?!`)'
    r'|(?<![\\\w*_])(?P<emphasis>\*\*|__|\*|_)(?![\s*_])'
    r'(?P<words>[^`*_]*?[^\s`*_])(?P=emphasis)(?![\w*_])'
)
_NOTE_BULLET = re.compile(r'([•*+–◦▪-]|[0-9]{1,9}[.)])[ \t]+(.+)')


def _recap_inline(text):
    plain, html = [], []
    offset = 0
    for match in _NOTE_INLINE.finditer(text):
        prefix = text[offset:match.start()]
        plain.append(prefix)
        html.append(escape(prefix))
        if match['escaped']:
            literal = match['escaped'][1:]
            plain.append(literal)
            html.append(escape(literal))
        else:
            literal = match['literal'] if match['code'] else match['words']
            if match['code']:
                tag = 'code'
            else:
                tag = 'strong' if len(match['emphasis']) == 2 else 'em'
            plain.append(literal)
            html.append(f'<{tag}>{escape(literal)}</{tag}>')
        offset = match.end()
    return ''.join(plain) + text[offset:], ''.join(html) + escape(text[offset:])


def _recap_summary(summary):
    """Render Reel's note sections and a limited subset of older Markdown."""
    plain, html, block = [], [], []
    block_type = None
    fence = None

    def flush():
        if block_type == 'code':
            html.append('<pre><code>' + escape('\n'.join(block)) + '</code></pre>')
        elif block_type == 'p':
            html.append('<p>' + '<br>'.join(block) + '</p>')
        elif block_type:
            html.append(f'<{block_type}>' + ''.join(block) + f'</{block_type}>')
        block.clear()

    for raw in summary.splitlines():
        line = raw.strip()
        marker = re.fullmatch(r'(`{3,}|~{3,})[^`~]*', line)
        if fence:
            if marker and set(line) == {fence[0]} and len(line) >= len(fence):
                flush()
                fence, block_type = None, None
            else:
                plain.append(raw)
                block.append(raw)
            continue
        heading = re.fullmatch(r'#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?', line)
        bold_heading = re.fullmatch(r'(?:\*\*(.+?)\*\*|__(.+?)__):?', line)
        bullet = _NOTE_BULLET.fullmatch(line)
        if marker or not line or heading or bold_heading or line.rstrip(':').casefold() in _NOTE_HEADINGS:
            flush()
            block_type = None
            if marker:
                fence, block_type = marker[1], 'code'
            elif not line:
                plain.append('')
            else:
                label = line
                if heading:
                    label = heading[1]
                elif bold_heading:
                    label = bold_heading[1] or bold_heading[2]
                text, markup = _recap_inline(label.rstrip(':'))
                plain.append(text)
                html.append(f'<h2>{markup}</h2>')
            continue
        if bullet:
            list_type = 'ol' if bullet[1][0].isdigit() else 'ul'
            if block_type != list_type:
                flush()
                block_type = list_type
            text, markup = _recap_inline(bullet[2])
            plain.append(raw[:len(raw) - len(raw.lstrip())] + (bullet[1] if list_type == 'ol' else '•') + ' ' + text)
            block.append(f'<li>{markup}</li>')
        else:
            if block_type != 'p':
                flush()
                block_type = 'p'
            text, markup = _recap_inline(raw)
            plain.append(text)
            block.append(markup)
    flush()
    return '\n'.join(plain), ''.join(html)


def recap_email_valid(address):
    return isinstance(address, str) and len(address) <= 320 and bool(
        re.fullmatch(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+", address))


def recap_message(recipients, title, summary, notion_url, message_id, *, blind_copy_owner=None):
    """Build a summary email with escaped supplied text and a stable ID."""
    from email.mime.multipart import MIMEMultipart
    from email.mime.text import MIMEText
    if (not recipients or (blind_copy_owner is None and any(not is_internal_email(address) for address in recipients))
            or (blind_copy_owner is not None and (not is_internal_email(blind_copy_owner)
                or blind_copy_owner not in recipients or any(not recap_email_valid(address) for address in recipients)))):
        raise DeliveryError('Invalid recap recipients')
    if blind_copy_owner is not None:
        greeting = 'Hi all'
    elif len(recipients) <= 3:
        names = [re.split(r'[._+\-]', address.split('@', 1)[0])[0].capitalize() for address in recipients]
        greeting = 'Hi ' + ' and '.join(names)
    else:
        greeting = 'Hi all'
    message = MIMEMultipart('alternative')
    message['To'] = blind_copy_owner or ', '.join(recipients)
    if blind_copy_owner is not None and len(recipients) > 1:
        message['Bcc'] = ', '.join(address for address in recipients if address != blind_copy_owner)
    message['Subject'] = 'Meeting recap: ' + title
    message['Message-ID'] = '<' + message_id + '>'
    plain_summary, html_summary = _recap_summary(summary)
    message.attach(MIMEText(f'{greeting},\n\n{plain_summary}\n\nMeeting notes: {notion_url}', 'plain', 'utf-8'))
    message.attach(MIMEText(f'<p>{escape(greeting)},</p>{html_summary}<p><a href="{escape(notion_url, quote=True)}">Meeting notes</a></p>', 'html', 'utf-8'))
    return message


def slack_recap_message(title, summary, notes_url):
    plain, _ = _recap_summary(summary)
    sections = {'outcome': [], 'actions': []}
    section = 'outcome'
    for line in plain.splitlines():
        line = line.strip()
        label = line.rstrip(':').casefold()
        if label in _NOTE_HEADINGS:
            if label in {'outcome', 'summary', 'overview', 'meeting summary'}:
                section = 'outcome'
            elif label in {'action items', 'action item', 'actions', 'next steps', 'follow-ups'}:
                section = 'actions'
            else:
                section = None
        elif line and section:
            sections[section].append(line)
    heading = ' '.join(title.split())[:150] or 'Meeting notes'
    blocks = [{'type': 'header', 'text': {'type': 'plain_text', 'text': heading}}]
    for key, label, limit, lines in (
        ('outcome', 'Outcome', 760, 4), ('actions', 'Action items', 720, 4),
    ):
        preview = '\n'.join(sections[key][:lines])
        if preview:
            if len(preview) > limit:
                preview = preview[:limit - 1].rstrip() + '…'
            blocks.append({'type': 'section', 'text': {'type': 'plain_text', 'text': f'{label}\n{preview}'}})
    blocks.append({'type': 'section', 'text': {
        'type': 'mrkdwn', 'verbatim': True, 'text': f'<{escape(notes_url, quote=False)}|Open in Reel>',
    }})
    return {'text': f'Reel meeting notes are ready: {heading}\n{notes_url}', 'blocks': blocks}


def _supported_link(value):
    from urllib.parse import urlsplit
    try:
        url = urlsplit(value)
        host = (url.hostname or '').lower()
        if url.scheme != 'https' or url.username or url.password or url.fragment or url.port not in (None, 443):
            return False
        return bool((host == 'meet.google.com' and re.fullmatch(r'/[a-z]{3}-[a-z]{4}-[a-z]{3}/?', url.path))
                    or ((host == 'zoom.us' or host.endswith('.zoom.us')) and (re.fullmatch(r'/j/[0-9]{9,11}/?', url.path) or re.fullmatch(r'/wc/[0-9]{9,12}/join/?', url.path)))
                    or (host == 'teams.microsoft.com' and (re.fullmatch(r'/l/meetup-join/[^/]+/[0-9]+/?', url.path) or re.fullmatch(r'/meet/[0-9]+/?', url.path)))
                    or (host == 'teams.live.com' and re.fullmatch(r'/meet/[0-9]+/?', url.path)))
    except (ValueError, TypeError):
        return False


def list_calendar_events(service, owner_email, calendar_ids, now=None):
    now = now or datetime.now(timezone.utc)
    time_min = (now - timedelta(hours=24)).astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
    time_max = (now + timedelta(days=7)).astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')
    result = []
    for calendar_id in calendar_ids:
        try:
            events = _all_pages(service.events().list, calendarId=calendar_id, timeMin=time_min, timeMax=time_max,
                                singleEvents=True, orderBy='startTime')
        except Exception as exc:
            if _calendar_unavailable(exc):
                continue
            raise
        # Preserve the public primary-calendar identifier used by existing recordings.
        source_id = owner_email if calendar_id == 'primary' else calendar_id
        result.extend(_project_calendar_events(events, source_id))
    return sorted(result, key=lambda item: timestamp(item['start']))


def _project_calendar_events(events, calendar_id):
    import html
    for event in events:
        title = str(event.get('summary') or '').strip()
        start = (event.get('start') or {}).get('dateTime')
        if event.get('status') == 'cancelled' or event.get('visibility') == 'private' or not title or re.search(r'\[(?:PRIVATE|NO[- ]?REC)\]', title, re.I) or not start:
            continue
        raw = [event.get('hangoutLink') or '']
        raw.extend(entry.get('uri', '') for entry in (event.get('conferenceData') or {}).get('entryPoints', []) if entry.get('entryPointType') == 'video')
        for field in ('location', 'description'):
            raw.extend(re.findall(r'https://[^\s<>"\']+', html.unescape(event.get(field) or ''), re.I))
        if not any(_supported_link(link.rstrip('.,;:!?)]}')) for link in raw):
            continue
        try:
            uid, occurrence = canonical_occurrence(event)
            start = timestamp(start)
        except DeliveryError:
            continue
        event_id = event.get('id')
        if not event_id:
            continue
        identifier = hashlib.sha256(f'{calendar_id}\0{event_id}\0{start}'.encode()).hexdigest()
        yield {'id': identifier, 'title': title, 'start': start, 'attendees': sorted(participant_emails(event)),
               'calendar': {'calendar_id': calendar_id, 'event_id': event_id, 'ical_uid': uid, 'occurrence_start': occurrence}}


def verify_firebase(token):
    from google.auth.transport.requests import Request
    from google.oauth2 import id_token
    project = firebase_project()
    if not project:
        raise DeliveryError('Authentication required')
    claims = id_token.verify_firebase_token(token, Request(), audience=project)
    require_current_team_session(project, claims, token)
    return claims


def configured_slack_recaps():
    token = os.getenv('REEL_SLACK_BOT_TOKEN', '').strip()
    return SlackRecaps(token) if token else None


def create_app(auth_verifier=verify_firebase, calendar_factory=calendar_service, *, store=None, calendar_store=None,
               providers=None, clock=None, slack=None):
    from flask import Flask, jsonify, request, g
    app = Flask(__name__)
    app.config['MAX_CONTENT_LENGTH'] = 16 * 1024 * 1024
    clock = clock or time.time
    dependencies = {}
    if slack is None:
        slack = configured_slack_recaps()

    @app.after_request
    def cors(response):
        origin = request.headers.get('Origin', '')
        if origin in trusted_origins():
            response.headers['Access-Control-Allow-Origin'] = origin
            response.vary.add('Origin')
            response.headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type'
            response.headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS'
        if request.path.startswith(('/delivery/meetings', '/delivery/calendar')):
            response.headers['Cache-Control'] = 'no-store'
        return response

    def owner():
        if public_account_access():
            raise DeliveryError('Organization delivery is unavailable')
        authorization = request.headers.get('Authorization', '')
        project = firebase_project()
        if not project or not authorization.startswith('Bearer '):
            raise DeliveryError('Authentication required')
        claims = auth_verifier(authorization[7:])
        email = str(claims.get('email') or '').lower()
        if (claims.get('iss') != f'https://securetoken.google.com/{project}' or claims.get('aud') != project
                or not claims.get('sub') or claims.get('email_verified') is not True or not is_internal_email(email)):
            raise DeliveryError('Authentication required')
        g.delivery_owner_uid = claims['sub']
        g.delivery_deadline = min(clock() + 570, float(claims.get('exp', clock() + 570)))
        return email

    def calendar_selection(email):
        if 'calendar_store' not in dependencies:
            if calendar_store is not None:
                dependencies['calendar_store'] = calendar_store
            elif bucket := os.getenv('CALENDAR_SELECTION_BUCKET'):
                dependencies['calendar_store'] = GCSStateStore(bucket, os.getenv('CALENDAR_SELECTION_PREFIX', ''), read_only=True)
            else:
                return ()
        return selected_calendar_ids(dependencies['calendar_store'], email, g.delivery_owner_uid)

    @app.get('/delivery/calendar')
    def calendar():
        try:
            email = owner()
        except Exception:
            return jsonify(error='Authentication required'), 401
        try:
            ids = calendar_selection(email)
            events = list_calendar_events(calendar_factory(email), email, ids) if ids else []
            if ids and calendar_selection(email) != ids:
                return jsonify(error='Calendar selection changed; refresh invitations'), 409
            return jsonify(events=events)
        except Exception:
            return jsonify(error='Calendar unavailable; try again'), 503

    def note_store():
        if 'store' not in dependencies:
            import os
            dependencies['store'] = store if store is not None else GCSStateStore(os.environ['DELIVERY_RECEIPTS_BUCKET'])
        return dependencies['store']

    @app.get('/delivery/meetings')
    def meetings():
        try:
            email = owner()
        except Exception:
            return jsonify(error='Authentication required'), 401
        try:
            cursor, limit = request.args.get('cursor', '0'), request.args.get('limit', '50')
            if not re.fullmatch(r'[0-9]{1,9}', cursor) or not re.fullmatch(r'[0-9]{1,3}', limit) or not 1 <= int(limit) <= 100:
                return jsonify(error='Invalid pagination'), 400
            entries = list_shared_notes(note_store(), email)
            start, count = int(cursor), int(limit)
            response = jsonify(meetings=entries[start:start + count],
                               next_cursor=str(start + count) if start + count < len(entries) else None)
            response.vary.add('Accept-Encoding')
            if response.content_length >= 4096 and request.accept_encodings['gzip'] > 0:
                response.set_data(gzip.compress(response.get_data(), compresslevel=3, mtime=0))
                response.headers['Content-Encoding'] = 'gzip'
            return response
        except Exception:
            app.logger.error('Meeting index unavailable')
            return jsonify(error='Meeting notes unavailable'), 503

    @app.post('/delivery/meetings/self-recording')
    def sync_self_recording():
        try:
            email = owner()
        except Exception:
            return jsonify(error='Authentication required'), 401
        try:
            recording_id, note = self_recording_note(email, request.get_json(silent=True))
        except (DeliveryError, ValueError):
            return jsonify(error='Invalid recording note'), 400
        try:
            save_self_recording(note_store(), email, recording_id, note)
            return jsonify(meeting_id=note['id'], revision=note['revision'])
        except Conflict as exc:
            return jsonify(error=str(exc)), 409
        except Exception:
            app.logger.error('Recording note sync unavailable')
            return jsonify(error='Meeting notes unavailable'), 503

    @app.get('/delivery/meetings/<meeting_id>')
    def meeting_detail(meeting_id):
        try:
            email = owner()
        except Exception:
            return jsonify(error='Authentication required'), 401
        if not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
            return jsonify(error='Not found'), 404
        try:
            note = read_shared_note(note_store(), meeting_id, email)
            return (jsonify(meeting=note), 200) if note else (jsonify(error='Not found'), 404)
        except Exception:
            app.logger.error('Meeting note unavailable')
            return jsonify(error='Meeting notes unavailable'), 503

    def workspace_request(meeting_id=None, *, edit=False, share=False):
        """Authenticate, then return (email, note, body). Raises LookupError for 404, PermissionError for 403."""
        email = owner()
        body = request.get_json(silent=True)
        if request.method == 'POST' and not isinstance(body, dict):
            raise workspace.WorkspaceError('Invalid request')
        if meeting_id is None:
            return email, None, body
        if not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
            raise LookupError
        note = read_shared_note(note_store(), meeting_id, email)
        if note is None:
            raise LookupError
        view = note['workspace']
        if (edit and not view['can_edit']) or (share and not view['can_share']):
            raise PermissionError
        return email, note, body

    def workspace_route(handler):
        from functools import wraps
        @wraps(handler)
        def run(*args, **kwargs):
            try:
                return handler(*args, **kwargs)
            except LookupError:
                return jsonify(error='Not found'), 404
            except PermissionError:
                return jsonify(error='You can read this note but not change it'), 403
            except workspace.WorkspaceError as exc:
                return jsonify(error=str(exc)), 400
            except DeliveryError as exc:
                if str(exc) in ('Authentication required', 'Organization delivery is unavailable'):
                    return jsonify(error='Authentication required'), 401
                app.logger.error('Meeting workspace unavailable')
                return jsonify(error='Meeting notes unavailable'), 503
            except Exception:
                app.logger.error('Meeting workspace unavailable')
                return jsonify(error='Meeting notes unavailable'), 503
        return run

    def refreshed(meeting_id, email):
        return jsonify(meeting=read_shared_note(note_store(), meeting_id, email))

    @app.post('/delivery/meetings/<meeting_id>/tasks')
    @workspace_route
    def meeting_tasks(meeting_id):
        email, _, body = workspace_request(meeting_id, edit=True)
        if 'add' in body:
            workspace.add_task(note_store(), meeting_id, email, body['add'], int(clock()))
        elif 'remove' in body:
            workspace.remove_task(note_store(), meeting_id, str(body['remove']))
        else:
            workspace.set_task(note_store(), meeting_id, email, body.get('task'), body.get('done'), int(clock()))
        return refreshed(meeting_id, email)

    @app.post('/delivery/meetings/<meeting_id>/summary')
    @workspace_route
    def meeting_summary(meeting_id):
        email, _, body = workspace_request(meeting_id, edit=True)
        workspace.set_summary(note_store(), meeting_id, email, None if body.get('restore') is True else body.get('text'), int(clock()))
        return refreshed(meeting_id, email)

    @app.post('/delivery/meetings/<meeting_id>/notes')
    @workspace_route
    def meeting_private_notes(meeting_id):
        email, _, body = workspace_request(meeting_id)
        workspace.set_private_note(note_store(), email, meeting_id, body.get('text'))
        return refreshed(meeting_id, email)

    @app.post('/delivery/meetings/<meeting_id>/folder')
    @workspace_route
    def meeting_folder(meeting_id):
        email, _, body = workspace_request(meeting_id)
        folder = body.get('folder_id')
        if folder is not None and not isinstance(folder, str):
            raise workspace.WorkspaceError('Invalid folder')
        workspace.place_in_folder(note_store(), email, meeting_id, folder)
        return refreshed(meeting_id, email)

    @app.post('/delivery/meetings/<meeting_id>/share')
    @workspace_route
    def meeting_share(meeting_id):
        email, note, body = workspace_request(meeting_id, share=True)
        add, remove = body.get('add', []), body.get('remove', [])
        if not isinstance(add, list) or not isinstance(remove, list) or len(add) + len(remove) > 50:
            raise workspace.WorkspaceError('Invalid people')
        role = body.get('role', 'editor')
        roles = body.get('roles') or {}
        if not isinstance(roles, dict) or len(roles) > 50:
            raise workspace.WorkspaceError('Invalid roles')
        before = set(note['workspace']['shared_with'])
        # Unlist first: a list entry without access is an integrity error, the reverse is only a missing row.
        for removed in before & {str(value).strip().lower() for value in remove}:
            if removed not in note['recipients']:
                remove_note_index(note_store(), meeting_id, removed)
        state = workspace.share(note_store(), meeting_id, note, add, remove, body.get('link_access'), role, roles)
        # Invited people find the note in their own list, marked as shared with them.
        for invited in state['shared_with']:
            update_note_index(note_store(), meeting_id, invited, None, lambda: None)
        emailed, failed = [], []
        for invited in [person for person in state['shared_with'] if person not in before]:
            try:
                send_invite(invited, email, note)
                emailed.append(invited)
            except Exception:
                app.logger.warning('Share invitation email failed')
                failed.append(invited)
        result = {'meeting': read_shared_note(note_store(), meeting_id, email)}
        if emailed or failed:
            result['invitations'] = {'emailed': emailed, 'failed': failed}
        return jsonify(**result)

    def send_invite(recipient, inviter, note, what=None, url=None):
        if 'providers' not in dependencies:
            if __package__:
                from .providers import configured_providers
            else:
                from providers import configured_providers
            dependencies['providers'] = providers if providers is not None else configured_providers(store=note_store())
        delivery = dependencies['providers']
        key = digest_key('share-invitation', note['id'], recipient)
        with delivery.context(lambda: None):
            if delivery.find_email(key, since=None):
                return
            draft = delivery.create_draft(key, invite_message(recipient, inviter, note, url or configured_notes_url(note['id']), what))
            delivery.send_draft(key, draft)

    @app.post('/delivery/meetings/<meeting_id>/regenerate')
    @workspace_route
    def meeting_regenerate(meeting_id):
        email, note, body = workspace_request(meeting_id, edit=True)
        my_notes = note['workspace']['my_notes'] if body.get('include_my_notes') is True else ''
        try:
            # A task nobody else took goes to the person asking for the rewrite.
            asker = ' '.join(part.capitalize() for part in re.split(r'[._+\-]+', email.split('@', 1)[0]) if part)
            text = assistant.regenerate_summary(note, str(body.get('template', 'standard')), str(body.get('language', '')), my_notes,
                                                meeting_owner=asker)
        except assistant.AssistantError as exc:
            return jsonify(error=str(exc)), exc.status
        workspace.set_summary(note_store(), meeting_id, 'notetaker', text, int(clock()),
                              {'template': str(body.get('template', 'standard')), 'language': str(body.get('language', '')),
                               'with_my_notes': bool(my_notes), 'requested_by': email})
        return refreshed(meeting_id, email)

    @app.post('/delivery/ask')
    @workspace_route
    def ask():
        email, _, body = workspace_request()
        meeting_id = body.get('meeting_id')
        if meeting_id is not None:
            if not isinstance(meeting_id, str) or not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
                raise LookupError
            note = read_shared_note(note_store(), meeting_id, email)
            if note is None:
                raise LookupError
            notes = [{**note, 'summary': note['workspace']['summary']['text'] if note['workspace']['summary'] else note.get('summary', '')}]
        else:
            notes = assistant.pick_context(str(body.get('question', '')), readable_notes(note_store(), email))
        try:
            result = assistant.answer_question(body.get('question'), notes, asked_by=email)
        except assistant.AssistantError as exc:
            return jsonify(error=str(exc)), exc.status
        titles = {note['id']: {'id': note['id'], 'title': note.get('title', ''), 'started_at': note.get('started_at', '')} for note in notes}
        return jsonify(answer=result['answer'], citations=[titles[value] for value in result['citations']])

    # ---- Shared folders ----
    def reconcile_access(meeting_id, emails):
        """List or unlist a meeting for each person, from the access they have now."""
        note, _ = note_store().load('notes/' + meeting_id)
        if note is None:
            return
        _validate_note(note, meeting_id)
        extra = workspace.load_extra(note_store(), meeting_id)
        for person in emails:
            if person in note['recipients']:
                continue
            if workspace.access_level(note, extra, person) == 'shared':
                update_note_index(note_store(), meeting_id, person, None, lambda: None)
            else:
                remove_note_index(note_store(), meeting_id, person)

    def sync_folder_meeting(folder, meeting_id, affected):
        members = folder['members'] if meeting_id in folder['meetings'] and not folder['deleted'] else {}
        workspace.grant_folder_access(note_store(), meeting_id, folder['id'], members)
        reconcile_access(meeting_id, set(affected) | set(members))

    def folder_view(folder, email):
        return {'id': folder['id'], 'name': folder['name'], 'owner': folder['owner'], 'is_owner': folder['owner'] == email,
                'role': folder['members'].get(email), 'members': [{'email': e, 'role': r} for e, r in folder['members'].items()],
                'meeting_ids': folder['meetings']}

    def my_shared_folders(email):
        folders = []
        for folder_id in workspace.load_user(note_store(), email)['shared_folders']:
            folder = workspace.load_folder(note_store(), folder_id)
            if folder and email in folder['members']:
                folders.append(folder_view(folder, email))
        return folders

    @app.route('/delivery/shared-folders', methods=['GET', 'POST'])
    @workspace_route
    def shared_folders():
        email, _, body = workspace_request()
        if request.method == 'GET':
            return jsonify(folders=my_shared_folders(email))
        result = {}
        if 'create' in body:
            result['created'] = workspace.create_shared_folder(note_store(), email, body['create'])
            return jsonify(folders=my_shared_folders(email), **result)
        folder = workspace.load_folder(note_store(), str(body.get('id', '')))
        if not folder or email not in folder['members']:
            raise LookupError
        editor = folder['members'][email] == 'editor'
        if 'rename' in body:
            if not editor:
                raise PermissionError
            name = workspace._folder_name(body['rename'])
            workspace.change_folder(note_store(), folder['id'], lambda state: state.update(name=name))
        elif 'add_member' in body:
            # Only the folder's owner adds people, so access never spreads through people who
            # were added later. New members can read; the owner can make them editors.
            if folder.get('owner') != email:
                raise PermissionError
            member, role = str(body['add_member']).strip().lower(), body.get('role', 'viewer')
            if not is_internal_email(member) or role not in workspace.ROLES:
                raise workspace.WorkspaceError('Folders can be shared only inside your organization')
            if member not in folder['members'] and len(folder['members']) >= workspace.MAX_FOLDER_MEMBERS:
                raise workspace.WorkspaceError('Too many people in this folder')
            new = member not in folder['members']
            folder = workspace.change_folder(note_store(), folder['id'], lambda state: state['members'].update({member: role}))
            workspace.join_shared_folder(note_store(), member, folder['id'])
            for meeting_id in folder['meetings']:
                sync_folder_meeting(folder, meeting_id, [member])
            if new:
                try:
                    send_invite(member, email, {'id': 'folder-' + folder['id'], 'title': folder['name']}, 'folder', (notes_base_url() or '') + '#meetings')
                    result['invitations'] = {'emailed': [member], 'failed': []}
                except Exception:
                    app.logger.warning('Folder invitation email failed')
                    result['invitations'] = {'emailed': [], 'failed': [member]}
        elif 'remove_member' in body:
            member = str(body['remove_member']).strip().lower()
            if member == folder['owner'] or (member != email and not editor):
                raise PermissionError
            folder = workspace.change_folder(note_store(), folder['id'], lambda state: state['members'].pop(member, None))
            workspace.leave_shared_folder(note_store(), member, folder['id'])
            for meeting_id in folder['meetings']:
                sync_folder_meeting(folder, meeting_id, [member])
        elif 'add_meeting' in body or 'remove_meeting' in body:
            meeting_id = str(body.get('add_meeting') or body.get('remove_meeting'))
            if not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
                raise LookupError
            if 'add_meeting' in body:
                note = read_shared_note(note_store(), meeting_id, email)
                # Only someone who was in the meeting can open its notes to a group.
                if note is None or not note['workspace']['can_share'] or not editor:
                    raise PermissionError
                folder = workspace.change_folder(note_store(), folder['id'], lambda state: state['meetings'].append(meeting_id)
                                                 if meeting_id not in state['meetings'] else None)
            else:
                if not editor:
                    raise PermissionError
                folder = workspace.change_folder(note_store(), folder['id'], lambda state: state.update(meetings=[m for m in state['meetings'] if m != meeting_id]))
            sync_folder_meeting(folder, meeting_id, folder['members'])
        elif body.get('delete') is True:
            if folder['owner'] != email:
                raise PermissionError
            folder = workspace.change_folder(note_store(), folder['id'], lambda state: state.update(deleted=True))
            for meeting_id in folder['meetings']:
                sync_folder_meeting(folder, meeting_id, folder['members'])
            for member in folder['members']:
                workspace.leave_shared_folder(note_store(), member, folder['id'])
        else:
            raise workspace.WorkspaceError('Invalid request')
        return jsonify(folders=my_shared_folders(email), **result)

    # ---- Saved prompts ----
    @app.route('/delivery/prompts', methods=['GET', 'POST'])
    @workspace_route
    def prompts():
        email, _, body = workspace_request()
        if request.method == 'POST':
            if isinstance(body.get('save'), dict):
                item = body['save']
                workspace.save_prompt(note_store(), email, item.get('title'), item.get('text'), item.get('scope', 'all'), item.get('team') is True)
            elif 'delete' in body:
                workspace.delete_prompt(note_store(), email, str(body['delete']))
            else:
                raise workspace.WorkspaceError('Invalid request')
        return jsonify(**workspace.list_prompts(note_store(), email))

    # ---- Connections for AI assistants (MCP) ----
    @app.route('/delivery/mcp-tokens', methods=['GET', 'POST'])
    @workspace_route
    def mcp_tokens():
        email, _, body = workspace_request()
        created = None
        if request.method == 'POST':
            if 'create' in body:
                token, token_id = workspace.create_token(note_store(), email, body['create'], int(clock()))
                created = {'id': token_id, 'token': token}
            elif 'revoke' in body:
                workspace.revoke_token(note_store(), email, str(body['revoke']))
            else:
                raise workspace.WorkspaceError('Invalid request')
        # Cloud Run terminates TLS in front of the app, so the request itself looks like plain http.
        local = request.host.split(':')[0] in ('localhost', '127.0.0.1')
        result = {'tokens': workspace.load_user(note_store(), email)['mcp_tokens'],
                  'endpoint': ('http://' if local else 'https://') + request.host + '/mcp'}
        if created:
            result['created'] = created
        return jsonify(**result)

    @app.route('/mcp', methods=['GET', 'POST', 'DELETE'])
    def mcp():
        if request.method != 'POST':
            return jsonify(error='Use POST'), 405
        authorization = request.headers.get('Authorization', '')
        email = workspace.token_owner(note_store(), authorization[7:].strip()) if authorization.startswith('Bearer ') else None
        if not email:
            return jsonify(error='A valid Reel Notetaker connection token is required'), 401
        message = request.get_json(silent=True)
        if not isinstance(message, dict) or message.get('jsonrpc') != '2.0' or not isinstance(message.get('method'), str):
            return jsonify(jsonrpc='2.0', id=None, error={'code': -32600, 'message': 'Invalid request'}), 400
        if 'id' not in message:
            return '', 202
        try:
            result = mcp_handle(email, message['method'], message.get('params') or {})
            return jsonify(jsonrpc='2.0', id=message['id'], result=result)
        except LookupError as exc:
            return jsonify(jsonrpc='2.0', id=message['id'], error={'code': -32601, 'message': str(exc) or 'Not found'})
        except (ValueError, workspace.WorkspaceError) as exc:
            return jsonify(jsonrpc='2.0', id=message['id'], error={'code': -32602, 'message': str(exc)})
        except Exception:
            app.logger.error('MCP request failed')
            return jsonify(jsonrpc='2.0', id=message['id'], error={'code': -32603, 'message': 'Meeting notes are unavailable right now'})

    def mcp_handle(email, method, params):
        if method == 'initialize':
            version = params.get('protocolVersion') if isinstance(params.get('protocolVersion'), str) else '2025-06-18'
            return {'protocolVersion': version, 'capabilities': {'tools': {}},
                    'serverInfo': {'name': 'reel-notetaker', 'version': '1.0.0'},
                    'instructions': 'Read-only access to the Reel Notetaker meeting notes this person can open.'}
        if method == 'ping':
            return {}
        if method == 'tools/list':
            return {'tools': MCP_TOOLS}
        if method != 'tools/call':
            raise LookupError('Unknown method')
        name, arguments = params.get('name'), params.get('arguments') or {}
        if not isinstance(arguments, dict):
            raise ValueError('arguments must be an object')
        data = mcp_tool(email, name, arguments)
        return {'content': [{'type': 'text', 'text': json.dumps(data, ensure_ascii=False, indent=1)}], 'isError': False}

    def mcp_tool(email, name, arguments):
        if name == 'list_meetings':
            query = str(arguments.get('query') or '').casefold()
            days = arguments.get('days')
            limit = min(int(arguments.get('limit') or 25), 100)
            notes = readable_notes(note_store(), email)
            if isinstance(days, int) and days > 0:
                cutoff = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(clock() - days * 86400))
                notes = [n for n in notes if n.get('started_at', '') >= cutoff]
            if query:
                notes = [n for n in notes if query in (n.get('title', '') + ' ' + n.get('summary', '') + ' ' + ' '.join(n.get('attendees', []))).casefold()]
            notes.sort(key=lambda n: n.get('started_at', ''), reverse=True)
            return [{'meeting_id': n['id'], 'title': n.get('title'), 'started_at': n.get('started_at'),
                     'attendees': n.get('attendees', []), 'summary': n.get('summary', '')[:600]} for n in notes[:limit]]
        if name == 'get_meeting':
            meeting_id = str(arguments.get('meeting_id', ''))
            if not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
                raise ValueError('meeting_id is the id from list_meetings')
            note = read_shared_note(note_store(), meeting_id, email)
            if note is None:
                raise LookupError('Meeting not found')
            view = note['workspace']
            result = {'meeting_id': meeting_id, 'title': note.get('title'), 'started_at': note.get('started_at'),
                      'duration_seconds': note.get('duration_seconds'), 'attendees': note.get('attendees', []),
                      'summary': view['summary']['text'] if view['summary'] else note.get('summary', ''),
                      'action_items_ticked': [text for text, state in view['tasks'].items() if state.get('done')],
                      'added_action_items': [{'text': t['text'], 'done': t.get('done') is True} for t in view['added_tasks']],
                      'my_private_notes': view['my_notes'], 'notes_url': note.get('notes_url')}
            if arguments.get('include_transcript', True) is not False:
                result['transcript'] = note.get('transcript_text', '')
            return result
        if name == 'search_transcripts':
            query = str(arguments.get('query') or '')
            if not 3 <= len(query.strip()) <= 200:
                raise ValueError('query must be 3 to 200 characters')
            notes = readable_notes(note_store(), email)
            titles = {n['id']: n for n in notes}
            return [{'meeting_id': r['id'], 'title': titles[r['id']].get('title'), 'started_at': titles[r['id']].get('started_at'),
                     'excerpt': r['snippet']} for r in search_transcripts(notes, query)]
        if name == 'list_action_items':
            status = arguments.get('status', 'open')
            items = []
            for note in sorted(readable_notes(note_store(), email), key=lambda n: n.get('started_at', ''), reverse=True)[:100]:
                extra = workspace.load_extra(note_store(), note['id'])
                for line in action_lines(note.get('summary', '')):
                    done = extra['tasks'].get(line, {}).get('done') is True
                    items.append({'meeting': note.get('title'), 'started_at': note.get('started_at'), 'meeting_id': note['id'], 'task': line, 'done': done})
                for task in extra['added']:
                    items.append({'meeting': note.get('title'), 'started_at': note.get('started_at'), 'meeting_id': note['id'], 'task': task['text'], 'done': task.get('done') is True})
            return [item for item in items if status == 'all' or (status == 'done') == item['done']][:500]
        raise LookupError('Unknown tool')

    @app.get('/delivery/search')
    @workspace_route
    def transcript_search():
        email, _, _ = workspace_request()
        query = request.args.get('q', '')
        if not 3 <= len(query.strip()) <= 200:
            raise workspace.WorkspaceError('Search for 3 to 200 characters')
        return jsonify(results=search_transcripts(readable_notes(note_store(), email), query))

    @app.route('/delivery/folders', methods=['GET', 'POST'])
    @workspace_route
    def folders():
        email, _, body = workspace_request()
        if request.method == 'POST':
            if 'create' in body:
                workspace.create_folder(note_store(), email, body['create'])
            elif 'delete' in body:
                workspace.delete_folder(note_store(), email, str(body['delete']))
            elif isinstance(body.get('rename'), dict):
                workspace.rename_folder(note_store(), email, str(body['rename'].get('id')), body['rename'].get('name'))
            else:
                raise workspace.WorkspaceError('Invalid request')
        return jsonify(folders=workspace.load_user(note_store(), email)['folders'])

    @app.post('/delivery/complete')
    def complete():
        try:
            email = owner()
        except Exception:
            return jsonify(error='Authentication required'), 401
        try:
            payload = request.get_json(silent=True)
            validate_payload(payload)
            if 'providers' not in dependencies:
                if __package__:
                    from .providers import configured_providers
                else:
                    from providers import configured_providers
                dependencies['providers'] = providers if providers is not None else configured_providers(store=note_store())
            note_store()
            receipt = deliver(payload, email, dependencies['store'], dependencies['providers'], calendar_factory, clock,
                              deadline=g.delivery_deadline, slack=slack,
                              calendar_selection=partial(calendar_selection, email))
            return jsonify(receipt)
        except DeliveryError as exc:
            data = {'error': str(exc), 'retryable': exc.status in (409, 503)}
            if isinstance(exc, CalendarSelectionRequired):
                data['code'] = 'calendar_selection_required'
            return jsonify(data), exc.status
        except Exception:
            app.logger.error('Meeting delivery failed; provider result remains retryable')
            return jsonify(error='Delivery could not be verified; retry this recording', retryable=True), 503

    return app


def validate_payload(payload):
    import hashlib
    import json
    import uuid
    if not isinstance(payload, dict) or set(payload) != {'id', 'title', 'started_at', 'attendees', 'summary', 'segments', 'calendar'}:
        raise DeliveryError('Invalid meeting payload')
    try:
        recording_id = str(uuid.UUID(payload['id']))
    except (ValueError, TypeError, AttributeError) as exc:
        raise DeliveryError('Invalid recording identity') from exc
    if not isinstance(payload['title'], str) or not payload['title'].strip() or not isinstance(payload['summary'], str) or not payload['summary'].strip():
        raise DeliveryError('Invalid meeting text')
    timestamp(payload['started_at'])
    if not isinstance(payload['attendees'], list) or any(not isinstance(item, str) for item in payload['attendees']):
        raise DeliveryError('Invalid attendees')
    if not isinstance(payload['segments'], list) or not payload['segments'] or any(not isinstance(item, dict) or not isinstance(item.get('text'), str) for item in payload['segments']):
        raise DeliveryError('Invalid transcript')
    if not any(item['text'].strip() for item in payload['segments']):
        raise DeliveryError('Empty transcript cannot be delivered')
    if payload['calendar'] is not None:
        validate_calendar_reference(payload['calendar'])
    # The hash binds the complete original supplied content, including summary
    # and transcript, to the recording identity; no content is stored here.
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()
    return recording_id, hashlib.sha256(encoded).hexdigest()


def format_transcript(segments):
    statuses = {
        'unavailable': 'Speaker identification unavailable for this recording.',
        'partial': 'Speaker identification is partial. Names are platform display labels. Timings are approximate.',
        'platform_captions': 'Speaker identification uses platform captions. Names are platform display labels. Timings are approximate.',
    }
    first = segments[0] if segments else {}
    attribution, coverage = first.get('speaker_attribution'), first.get('speaker_coverage')
    status = ''
    if (isinstance(attribution, str) and isinstance(coverage, (int, float))
            and not isinstance(coverage, bool) and 0 <= coverage <= 1):
        status = statuses.get(attribution, '')
    labels, times = [], []
    for segment in segments:
        name = segment.get('speaker_roster_name') or segment.get('speaker_name')
        if (not (status and attribution == 'unavailable')
                and segment.get('speaker_source') in ('google_meet_caption', 'teams_caption')
                and segment.get('speaker_match') == 'caption_text_match'
                and isinstance(name, str) and len(name) <= 120
                and not any(category(char) in ('Cc', 'Cf', 'Zl', 'Zp') for char in name)):
            labels.append(name.strip())
        elif (segment.get('speaker_source') == 'audio' and isinstance(name, str)
              and re.fullmatch(r'Speaker [1-9]\d?', name)):
            labels.append(name)
        elif (segment.get('label_source') == 'audio' and isinstance(segment.get('speaker_label'), str)
              and re.fullmatch(r'Speaker [1-9]\d?', segment['speaker_label'])):
            labels.append(segment['speaker_label'])
        elif (segment.get('label_source') == 'browser_caption' and isinstance(segment.get('speaker_label'), str)
              and 0 < len(segment['speaker_label']) <= 120 and segment['speaker_label'].isprintable()
              and not set('<>') & set(segment['speaker_label'])):
            labels.append(segment['speaker_label'] + ' (browser caption)')
        else:
            labels.append('')
        start = segment.get('start')
        times.append(start if type(start) in (int, float) and 0 <= start < 1_000_000_000 and math.isfinite(start) else None)
    label_speakers = bool(status or any(labels))
    if not label_speakers and (not any(value is not None for value in times) or times == [0]):
        return '\n'.join(segment['text'] for segment in segments)
    def line(label, segment, start):
        text = segment['text'].strip()
        match = re.match(r'^\s*(\[\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\])\s*', text)
        stamp = match.group(1) if match else ''
        if match:
            text = text[match.end():]
        elif start is not None:
            seconds = int(start)
            stamp = f'[{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}]'
        body = f"{label or 'Speaker unknown'}: {text}" if label_speakers else text
        return f'{stamp} {body}' if stamp else body
    transcript = '\n'.join(line(label, segment, start) for label, segment, start in zip(labels, segments, times))
    return f'{status}\n\n{transcript}' if status else transcript


class GCSStateStore:
    """GCS JSON API receipts, guarded by object generation preconditions."""
    def __init__(self, bucket, prefix='delivery', *, read_only=False):
        self._sessions = local()
        self._scope = 'https://www.googleapis.com/auth/devstorage.read_only' if read_only else 'https://www.googleapis.com/auth/devstorage.read_write'
        self.bucket = bucket
        self.prefix = prefix.strip('/')

    @property
    def session(self):
        # requests sessions and credential refresh state are not shared across workers.
        if not hasattr(self._sessions, 'value'):
            import google.auth
            from google.auth.transport.requests import AuthorizedSession
            credentials, _ = google.auth.default(scopes=[self._scope])
            self._sessions.value = AuthorizedSession(credentials)
        return self._sessions.value

    def _name(self, key):
        return f'{self.prefix}/{key}.json' if self.prefix else f'{key}.json'

    def _object_url(self, key):
        from urllib.parse import quote
        return f'https://storage.googleapis.com/storage/v1/b/{quote(self.bucket, safe="")}/o/{quote(self._name(key), safe="")}'

    @staticmethod
    def _decode_state(response):
        response.raise_for_status()
        state = response.json()
        if not isinstance(state, dict):
            raise DeliveryError('Invalid receipt state')
        return state

    def read_current(self, key):
        """Read the latest live object in one call when no CAS generation is needed."""
        response = self.session.get(self._object_url(key), params={'alt': 'media'}, timeout=30)
        return None if response.status_code == 404 else self._decode_state(response)

    def load(self, key):
        url = self._object_url(key)
        response = self.session.get(url, timeout=30)
        if response.status_code == 404:
            return None, 0
        response.raise_for_status()
        generation = int(response.json()['generation'])
        response = self.session.get(url, params={'alt':'media', 'ifGenerationMatch':generation}, timeout=30)
        return self._decode_state(response), generation

    def cas(self, key, state, generation):
        import json
        from urllib.parse import quote
        from google.api_core.exceptions import PreconditionFailed
        url = f'https://storage.googleapis.com/upload/storage/v1/b/{quote(self.bucket, safe="")}/o'
        response = self.session.post(url, params={'uploadType':'media', 'name':self._name(key), 'ifGenerationMatch':generation}, data=json.dumps(state, separators=(',', ':')).encode(), headers={'Content-Type':'application/json'}, timeout=30)
        if response.status_code == 412:
            raise PreconditionFailed('Receipt generation changed')
        response.raise_for_status()
        return int(response.json()['generation'])


def digest_key(*parts):
    import hashlib
    import json
    return hashlib.sha256(json.dumps(parts, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def _index_key(email):
    return 'notes-index/' + digest_key(email)


def _validate_note(note, meeting_id):
    if (not isinstance(note, dict) or note.get('id') != meeting_id
            or not isinstance(note.get('recipients'), list) or not note['recipients']
            or any(not is_internal_email(email) for email in note['recipients'])
            or not isinstance(note.get('segments'), list) or not isinstance(note.get('transcript_text'), str)):
        raise DeliveryError('Invalid shared note state')
    return note


def validated_notes_url(url, meeting_id):
    suffix = '#meetings/' + meeting_id
    if isinstance(url, str) and url.endswith(suffix):
        base = url[:-len(suffix)]
        if base and _safe_url(base, origin_only=False) == base and '\\' not in base:
            return url
    raise ProviderPending('Meeting notes URL is invalid for this occurrence')


def configured_notes_url(meeting_id):
    base = notes_base_url()
    if not base:
        raise ProviderPending('Meeting notes URL is unavailable')
    return validated_notes_url(f'{base}#meetings/{meeting_id}', meeting_id)


def read_shared_note(store, meeting_id, email):
    note = workspace.read_state(store, 'notes/' + meeting_id)
    if note is None:
        return None
    _validate_note(note, meeting_id)
    extra = workspace.load_extra(store, meeting_id)
    level = workspace.access_level(note, extra, email)
    if level is None:
        return None
    ids = []
    if level == 'recipient':
        index = workspace.read_state(store, _index_key(email))
        if not isinstance(index, dict) or not isinstance(index.get('meetings'), dict):
            raise DeliveryError('Invalid meeting index')
        ids = index['meetings'].get(meeting_id)
        if not isinstance(ids, list) or any(not isinstance(value, str) for value in ids):
            raise DeliveryError('Invalid meeting index entry')
    if level == 'organization':
        # A link opens the summary. The transcript is for people who were invited.
        note = {**note, 'segments': [], 'transcript_text': ''}
    return {**note, 'local_recording_ids': ids,
            'workspace': workspace.view(note, extra, workspace.load_user(store, email), level, email)}


# Each GCS session belongs to a single worker thread. Keep the workers around so
# the next listing can reuse the authorized connections, never the note contents.
_note_readers = ThreadPoolExecutor(max_workers=16, thread_name_prefix='meeting-index')


def list_shared_notes(store, email):
    index = workspace.read_state(store, _index_key(email))
    if index is None:
        return []
    if not isinstance(index.get('meetings'), dict):
        raise DeliveryError('Invalid meeting index')
    user = workspace.load_user(store, email)
    def read_entry(meeting_id):
        if not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
            raise DeliveryError('Invalid meeting index entry')
        ids = index['meetings'][meeting_id]
        if not isinstance(ids, list) or any(not isinstance(value, str) for value in ids):
            raise DeliveryError('Invalid meeting index entry')
        note = workspace.read_state(store, 'notes/' + meeting_id)
        if note is None:
            raise DeliveryError('Invalid meeting index entry')
        _validate_note(note, meeting_id)
        extra = workspace.load_extra(store, meeting_id)
        level = workspace.access_level(note, extra, email)
        if level not in ('recipient', 'shared'):
            raise DeliveryError('Invalid meeting index entry')
        open_tasks = sum(1 for state in extra['tasks'].values() if state.get('done')) + sum(1 for task in extra['added'] if task.get('done'))
        return {**{k:v for k,v in note.items() if k not in ('segments', 'transcript_text')}, 'local_recording_ids':ids,
                'shared_with_me': level == 'shared', 'folder_id': user['meeting_folders'].get(meeting_id),
                'tasks_done': open_tasks, 'tasks_added': len(extra['added']),
                # Enough to show one list of action items across meetings without opening each note.
                'task_state': {text: state.get('done') is True for text, state in extra['tasks'].items()},
                'added_tasks': [{'id': task['id'], 'text': task['text'], 'done': task.get('done') is True} for task in extra['added']],
                **({'summary': extra['summary']['text'], 'summary_edited': True} if extra['summary'] else {})}
    # Keep the shared concurrency limit, while replacing each finished read
    # immediately. A slow object no longer stalls an entire batch of 16.
    keys = iter(index['meetings'])
    exhausted = object()
    pending = set()
    result = []
    try:
        for _ in range(16):
            meeting_id = next(keys, exhausted)
            if meeting_id is exhausted:
                break
            pending.add(_note_readers.submit(read_entry, meeting_id))
        while pending:
            done, pending = wait(pending, return_when=FIRST_COMPLETED)
            for future in done:
                result.append(future.result())
                meeting_id = next(keys, exhausted)
                if meeting_id is not exhausted:
                    pending.add(_note_readers.submit(read_entry, meeting_id))
    finally:
        for future in pending:
            future.cancel()
    return sorted(result, key=lambda item:(item['started_at'], item['id']), reverse=True)


def self_recording_note(email, body):
    fields = {'recording_id', 'started_at', 'duration_seconds', 'title', 'summary', 'transcript', 'revision'}
    if (not isinstance(body, dict) or set(body) != fields
            or any(not isinstance(body[k], str) for k in fields - {'duration_seconds', 'revision'})
            or not re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|\+00:00)', body['started_at'])
            or type(body['duration_seconds']) not in (int, float) or not 0 <= body['duration_seconds'] < 2**53
            or type(body['revision']) is not int or not 1 <= body['revision'] < 2**63
            or not body['title'].strip() or len(body['title']) > 1000 or len(body['summary']) > 100000):
        raise ValueError
    recording_id = str(UUID(body['recording_id']))
    if recording_id != body['recording_id'].lower():
        raise ValueError
    meeting_id = 'reel_' + digest_key('self-recording', email, recording_id)
    return recording_id, {
        'id': meeting_id, 'source': 'self-recording', 'revision': body['revision'],
        'title': body['title'], 'started_at': timestamp(body['started_at']),
        'attendees': [email], 'recipients': [email], 'duration_seconds': body['duration_seconds'],
        'summary': body['summary'], 'transcript_status': 'complete' if body['transcript'] else 'unavailable',
        'route': 'private', 'segments': [], 'transcript_text': body['transcript'],
    }


def save_self_recording(store, email, recording_id, note):
    from google.api_core.exceptions import PreconditionFailed
    key = 'notes/' + note['id']
    for _ in range(20):
        current, generation = store.load(key)
        if current == note:
            break
        if current is not None:
            _validate_note(current, note['id'])
            if (current.get('source') != 'self-recording' or current['recipients'] != [email]
                    or current['revision'] >= note['revision']):
                raise Conflict('Recording revision conflict')
        try:
            store.cas(key, note, generation)
            break
        except PreconditionFailed:
            continue
    else:
        raise DeliveryError('Recording changed repeatedly')
    # Repair a partial write even when the note itself was already up to date.
    update_note_index(store, note['id'], email, recording_id, lambda: None)


def publish_shared_note(store, note, owner, recording_id, fence):
    from google.api_core.exceptions import PreconditionFailed
    meeting_id = note['id']
    _validate_note(note, meeting_id)
    key = 'notes/' + meeting_id
    fence()
    existing, generation = store.load(key)
    fence()
    if existing is None:
        try:
            fence()
            store.cas(key, note, generation)
            fence()
            existing = note
        except PreconditionFailed:
            fence()
            existing, _ = store.load(key)
            fence()
    if existing != note:
        raise Conflict('Canonical meeting note changed')
    for email in note['recipients']:
        update_note_index(store, meeting_id, email, recording_id if email == owner else None, fence)


def update_note_index(store, meeting_id, email, recording_id, fence):
    from google.api_core.exceptions import PreconditionFailed
    key = _index_key(email)
    for _ in range(20):
        fence()
        index, generation = store.load(key)
        fence()
        if index is None:
            index = {'meetings':{}}
        if not isinstance(index.get('meetings'), dict):
            raise DeliveryError('Invalid meeting index')
        entries = index['meetings']
        ids = entries.get(meeting_id, [])
        if not isinstance(ids, list) or any(not isinstance(value, str) for value in ids):
            raise DeliveryError('Invalid meeting index entry')
        ids = list(ids)
        if recording_id and recording_id not in ids:
            ids.append(recording_id)
        if entries.get(meeting_id) == ids:
            return
        entries[meeting_id] = ids
        try:
            fence()
            store.cas(key, index, generation)
            fence()
            return
        except PreconditionFailed:
            continue
    raise Conflict('Meeting index changed repeatedly')


def action_lines(summary):
    """Action items as the page shows them: lines under an "Action items" heading."""
    lines, inside = [], False
    for raw in str(summary or '').split('\n'):
        line = raw.strip()
        if not line:
            continue
        bullet = re.match(r'^[-•*]\s+(.*)$', line)
        if not bullet and len(line) <= 48 and not re.search(r'[.!?]$', line.rstrip(':')) and ': ' not in line:
            inside = bool(re.fullmatch(r'(?i)(action items|next steps|follow[- ]ups?):?', line))
            continue
        if inside:
            lines.append(bullet.group(1) if bullet else line)
    return lines


MCP_TOOLS = [
    {'name': 'list_meetings', 'description': 'List meetings whose notes you can open, newest first, with a short summary.',
     'inputSchema': {'type': 'object', 'properties': {
         'query': {'type': 'string', 'description': 'Words to match in the title, summary or attendees'},
         'days': {'type': 'integer', 'description': 'Only meetings from the last N days'},
         'limit': {'type': 'integer', 'description': 'At most this many meetings (default 25, max 100)'}}}},
    {'name': 'get_meeting', 'description': 'Full notes for one meeting: summary, action items, your private notes and the transcript.',
     'inputSchema': {'type': 'object', 'required': ['meeting_id'], 'properties': {
         'meeting_id': {'type': 'string', 'description': 'The meeting_id from list_meetings'},
         'include_transcript': {'type': 'boolean', 'description': 'Include the full transcript (default true)'}}}},
    {'name': 'search_transcripts', 'description': 'Find meetings whose transcript contains exact words, with the matching excerpt.',
     'inputSchema': {'type': 'object', 'required': ['query'], 'properties': {'query': {'type': 'string'}}}},
    {'name': 'list_action_items', 'description': 'Action items across your meetings, with whether each is ticked off.',
     'inputSchema': {'type': 'object', 'properties': {'status': {'type': 'string', 'enum': ['open', 'done', 'all']}}}},
]


def readable_notes(store, email):
    """Every full note this person may read from their own list (attended or invited)."""
    index = workspace.read_state(store, _index_key(email))
    if index is None:
        return []
    if not isinstance(index.get('meetings'), dict):
        raise DeliveryError('Invalid meeting index')
    def read(meeting_id):
        if not re.fullmatch(r'reel_[0-9a-f]{64}', meeting_id):
            return None
        note = workspace.read_state(store, 'notes/' + meeting_id)
        if note is None:
            return None
        _validate_note(note, meeting_id)
        extra = workspace.load_extra(store, meeting_id)
        if workspace.access_level(note, extra, email) not in ('recipient', 'shared'):
            return None
        return {**note, 'summary': extra['summary']['text'] if extra['summary'] else note.get('summary', '')}
    with ThreadPoolExecutor(max_workers=8) as pool:
        return [note for note in pool.map(read, list(index['meetings'])[:300]) if note]


def search_transcripts(notes, query, limit=50):
    needle = ' '.join(query.split()).casefold()
    results = []
    for note in notes:
        text = ' '.join(str(note.get('transcript_text') or '').split())
        position = text.casefold().find(needle)
        if position < 0:
            continue
        start = max(0, position - 70)
        snippet = ('…' if start else '') + text[start:position + len(needle) + 90].strip() + '…'
        results.append({'id': note['id'], 'snippet': snippet})
    results.sort(key=lambda item: next((n['started_at'] for n in notes if n['id'] == item['id']), ''), reverse=True)
    return results[:limit]


def invite_message(recipient, inviter, note, url, what=None):
    from email.mime.multipart import MIMEMultipart
    from email.mime.text import MIMEText
    first = re.split(r'[._+\-]', recipient.split('@', 1)[0])[0].capitalize() or 'there'
    who = ' '.join(part.capitalize() for part in re.split(r'[._+\-]', inviter.split('@', 1)[0]) if part) or inviter
    title = ' '.join(str(note.get('title') or 'a meeting').split())[:150]
    message = MIMEMultipart('alternative')
    message['To'] = recipient
    if what == 'folder':
        message['Subject'] = f'{who} shared a folder of meeting notes: {title}'
        plain = f'Hi {first},\n\n{who} added you to the shared folder "{title}" in Reel Notetaker. Its meeting notes are now in your list.\n\nOpen Reel Notetaker: {url}'
        html = (f'<p>Hi {escape(first)},</p><p>{escape(who)} added you to the shared folder &ldquo;{escape(title)}&rdquo; in Reel Notetaker. '
                f'Its meeting notes are now in your list.</p><p><a href="{escape(url, quote=True)}">Open Reel Notetaker</a></p>')
    else:
        message['Subject'] = f'{who} shared meeting notes: {title}'
        plain = f'Hi {first},\n\n{who} shared the notes from "{title}" with you in Reel Notetaker.\n\nOpen the notes: {url}'
        html = (f'<p>Hi {escape(first)},</p><p>{escape(who)} shared the notes from &ldquo;{escape(title)}&rdquo; with you in Reel Notetaker.</p>'
                f'<p><a href="{escape(url, quote=True)}">Open the notes</a></p>')
    message.attach(MIMEText(plain, 'plain', 'utf-8'))
    message.attach(MIMEText(html, 'html', 'utf-8'))
    return message


def remove_note_index(store, meeting_id, email):
    """Drop a note from the list of someone it is no longer shared with."""
    from google.api_core.exceptions import PreconditionFailed
    key = _index_key(email)
    for _ in range(20):
        index, generation = store.load(key)
        if not isinstance(index, dict) or not isinstance(index.get('meetings'), dict) or meeting_id not in index['meetings']:
            return
        del index['meetings'][meeting_id]
        try:
            store.cas(key, index, generation)
            return
        except PreconditionFailed:
            continue
    raise Conflict('Meeting index changed repeatedly')


def bind_recording(store, owner, recording_id, content_hash, occurrence_key):
    """Durably bind one owner's recording to its original content and occurrence."""
    key = 'recording/' + digest_key(owner, recording_id)
    state, generation = store.load(key)
    expected = {'content_hash':content_hash, 'occurrence_key':occurrence_key}
    if state is None:
        try:
            store.cas(key, expected, generation)
            return
        except Exception as exc:
            from google.api_core.exceptions import PreconditionFailed
            if not isinstance(exc, PreconditionFailed):
                raise
            state, _ = store.load(key)
    if state != expected:
        raise Conflict('Recording content or identity changed')


def reserve_occurrence(store, identity, recording_key, now, lease_seconds=660):
    """Reserve one occurrence; a completed receipt is reused across recordings."""
    import uuid
    key = 'occurrence/' + digest_key(*identity)
    state, generation = store.load(key)
    if state and state.get('receipt'):
        return key, None, state['receipt']
    if state and state.get('lease_until', 0) > now:
        raise Conflict('Delivery is already in progress')
    token = uuid.uuid4().hex
    state = dict(state or {})
    state.update({'lease_token':token, 'lease_until':now + lease_seconds, 'recording_key':state.get('recording_key', recording_key)})
    # The first recording owns a pending occurrence. Another capture may only
    # reuse its confirmed result; it cannot replace an unfinished transcript.
    if state['recording_key'] != recording_key:
        raise Conflict('Another recording owns this occurrence')
    try:
        store.cas(key, state, generation)
    except Exception as exc:
        from google.api_core.exceptions import PreconditionFailed
        if isinstance(exc, PreconditionFailed):
            raise Conflict('Delivery is already in progress') from exc
        raise
    return key, token, None


def checkpoint(store, key, token, now, updates):
    state, generation = store.load(key)
    if not state or state.get('lease_token') != token or state.get('lease_until', 0) <= now:
        raise DeliveryError('Delivery claim expired')
    state.update(updates)
    store.cas(key, state, generation)
    return state


class Conflict(DeliveryError):
    status = 409


class Forbidden(DeliveryError):
    status = 403


class CalendarSelectionRequired(Forbidden):
    pass


class ProviderPending(DeliveryError):
    status = 503


class ProviderRejected(ProviderPending):
    """An explicit provider rejection proves no object was created."""

    def __init__(self, message, *, retry_after=0):
        super().__init__(message)
        self.retry_after = retry_after


def deliver(payload, owner, store, providers, calendar_factory, clock, deadline=None, *, slack=None,
            followup_items=None, calendar_selection=None, retry_slack=False, defer_slack=False, invited=None):
    """File and share verified notes, then deliver the recap."""
    recording_id, content_hash = validate_payload(payload)
    deadline = deadline or clock() + 570  # Gunicorn kills the synchronous worker at 600s.
    calendar_context = None
    roster_complete = False
    conceal_recap_recipients = False
    invited_set = None
    if payload['calendar'] is None:
        identity = ('manual', owner, recording_id)
        attendees, recipients, recap_recipients = [owner], [owner], [owner]
        title = payload['title']
    else:
        ids = calendar_selection() if calendar_selection else ()
        if not ids:
            raise CalendarSelectionRequired('Select the meeting calendar before delivering notes')
        event = resolve_occurrence(calendar_factory(owner), payload['calendar'], ids, owner_email=owner)
        if calendar_selection() != ids:
            raise Conflict('Calendar selection changed before notes could be verified')
        attendees = sorted(participant_emails(event))
        roster_complete = event.get('guestsCanSeeOtherGuests') is not False and all(
            isinstance(person, dict) and (person.get('resource') is True or (
                isinstance(person.get('email'), str) and person['email'].strip()
                and person.get('additionalGuests', 0) == 0))
            for person in [event.get('organizer'), *(event.get('attendees') or [])])
        if owner not in attendees:
            raise Forbidden('Only an invited participant or organizer can deliver this meeting')
        ical_uid, original_start = canonical_occurrence(event)
        identity = ('calendar', ical_uid, original_start)
        calendar_context = {'event_id': event.get('id') or '', 'series_id': event.get('recurringEventId') or '',
                            'ical_uid': ical_uid, 'original_start': original_start}
        recipients = internal_recipients(event)
        recap_recipients = sorted(email for email in attendees if recap_email_valid(email))
        if invited is not None:
            # Only people already invited when the recording started; someone added afterwards gets nothing.
            invited_set = {str(e).strip().lower() for e in invited} | {owner}
            recipients = [email for email in recipients if email in invited_set]
            recap_recipients = [email for email in recap_recipients if email in invited_set]
        conceal_recap_recipients = event.get('guestsCanSeeOtherGuests') is False or recap_recipients != recipients
        title = str(event.get('summary') or payload['title'])
    occurrence_key = 'occurrence/' + digest_key(*identity)
    recording_key = digest_key(owner, recording_id)
    bind_recording(store, owner, recording_id, content_hash, occurrence_key)
    key, token, receipt = reserve_occurrence(store, identity, recording_key, clock())
    if receipt:
        original_recipients = receipt.get('recipients') if isinstance(receipt, dict) else None
        if (not isinstance(original_recipients, list) or not original_recipients
                or any(not is_internal_email(email) for email in original_recipients)
                or owner not in original_recipients):
            raise Forbidden('Meeting is unavailable')
        state, _ = store.load(key)
        # Old receipts cannot authorize creating a note from a later capture.
        if receipt.get('notes_url'):
            def duplicate_fence():
                if clock() + 30 >= deadline:
                    raise Conflict('Delivery deadline expired; retry this recording')
            meeting_id = 'reel_' + digest_key(*identity)
            duplicate_fence()
            note, _ = store.load('notes/' + meeting_id)
            duplicate_fence()
            if note is None:
                raise ProviderPending('Canonical meeting note is unavailable')
            _validate_note(note, meeting_id)
            if owner in note['recipients']:
                update_note_index(store, meeting_id, owner, recording_id, duplicate_fence)
        duplicate = state['recording_key'] != recording_key
        if (retry_slack and slack is not None and not duplicate and receipt.get('slack_retry_pending') is True
                and receipt.get('notes_url')):
            receipt = retry_saved_slack(store, key, recording_key, receipt, note, slack, clock, deadline)
        return {**receipt, 'suppressed_duplicate':duplicate}

    def fence():
        state, _ = store.load(key)
        if clock() + 30 >= deadline or not state or state.get('lease_token') != token or state.get('lease_until', 0) <= clock() + 30:
            raise Conflict('Delivery claim expired; retry this recording')
        return state

    def save(**updates):
        fence()
        state = checkpoint(store, key, token, clock(), updates)
        fence()
        return state

    attempted = set()
    try:
        with providers.context(fence):
            state = fence()
            email_ledger = ('email_started_at', 'email', 'email_create_uncertain', 'email_retry_after')
            resend = getattr(providers, 'resend_recaps', None)
            transport = 'resend' if resend else 'gmail'
            sender = resend.sender if resend else getattr(providers, 'recap_sender', None)
            if sender and (state.get('email') or {}).get('state') != 'sent' and any(field in state for field in email_ledger):
                previous_transport = state.get('email_transport', 'gmail')
                previous_sender = state.get('email_sender') or providers.legacy_recap_sender
                if previous_transport != transport or previous_sender != sender:
                    raise ProviderPending('Unresolved recap belongs to a different email outbox')
            if (retry_slack and slack is not None and 'slack_retry_eligible' not in state
                    and not any(field in state for field in email_ledger)):
                state = save(slack_retry_eligible=True)
            # Recipient/title/route inputs belong to the first authoritative
            # snapshot, not a later invite edit during provider recovery.
            if 'recipients' not in state:
                if invited_set is not None and set(attendees) != invited_set:
                    roster_complete = False
                state = save(recipients=recipients, recap_recipients=recap_recipients,
                             conceal_recap_recipients=conceal_recap_recipients, attendees=attendees,
                             title=title, calendar_context=calendar_context, roster_complete=roster_complete)
            recipients, attendees, title = state['recipients'], state['attendees'], state['title']
            recap_recipients = state.get('recap_recipients', recipients)
            blind_copy_owner = owner if state.get('conceal_recap_recipients') else None
            calendar_context = state.get('calendar_context')
            delivery_payload = {**payload, 'title':title}
            transcript = format_transcript(payload['segments'])
            meeting_id = 'reel_' + digest_key(*identity)
            notes_url = state.get('notes_url')
            if 'notes_url' in state:
                validated_notes_url(notes_url, meeting_id)
            else:
                # Older workers could publish the immutable note before their
                # next occurrence checkpoint. Recover only its original URL.
                existing, _ = store.load('notes/' + meeting_id)
                fence()
                if existing is not None:
                    _validate_note(existing, meeting_id)
                    if (existing['recipients'] != recipients or existing.get('attendees') != attendees
                            or existing['segments'] != payload['segments'] or existing['transcript_text'] != transcript
                            or existing.get('title') != title or existing.get('summary') != payload['summary']
                            or existing.get('started_at') != payload['started_at']):
                        raise Conflict('Canonical meeting note changed')
                    notes_url = validated_notes_url(existing.get('notes_url'), meeting_id)
                    state = save(notes_url=notes_url)
                elif state.get('notes_published'):
                    raise ProviderPending('Canonical meeting note is unavailable')
            # Re-evaluate the allow-list on every attempt. A stale enabled flag or
            # a persisted page cannot override opt-out, while an explicit false
            # remains sticky for retries after configuration changes.
            filing = (state.get('notion_filing') is not False
                      and notion_filing_allowed(owner, recipients))
            if state.get('notion_filing') != filing:
                updates = {}
                people = [email for email in attendees if not email.endswith('@resource.calendar.google.com')]
                one_on_one_route = getattr(providers, 'one_on_one_route', None)
                if (filing and not private_archive_only() and not state.get('notion') and one_on_one_route and len(people) == 2
                        and all(is_internal_email(email) for email in people)):
                    # A 1:1 goes straight to that teammate's own 1:1 database. When another
                    # notetaker already filed this 1:1 there, don't add a second page.
                    route = one_on_one_route(title, people)
                    fence()
                    if route:
                        if providers.one_on_one_filed(route, title, payload['started_at']):
                            filing, route = False, {'kind': 'reel'}
                            updates['route_verified'] = True
                        fence()
                        updates['route'] = route
                state = save(notion_filing=filing, **updates)
            file_in_notion = filing
            destination = {}
            if file_in_notion and private_archive_only():
                database = None
                if (calendar_context and state.get('roster_complete')
                        and os.getenv('REEL_DELIVERY_PROVIDER', 'standalone').strip() == 'canonical'):
                    database = private_one_on_one_database(attendees, recipients)
                if 'private_archive_database' not in state:
                    # Older attempts may already have created a page in the private Calls database.
                    if state.get('notion') or state.get('notion_retry_after'):
                        database = None
                    state = save(private_archive_database=database)
                pinned = state['private_archive_database']
                if pinned and pinned != database:
                    raise ProviderPending('Private 1:1 destination is no longer authorized')
                if pinned:
                    destination = {'database_id': pinned}
            page = state.get('notion') if file_in_notion and not private_archive_only() else None if file_in_notion else {'page_id': '', 'url': ''}
            if not page:
                if state.get('notion_create_uncertain') is False and state.get('notion_retry_after', 0) > clock():
                    raise Conflict('Notion requested a later retry')
                page = providers.find_notion(meeting_id, **destination)
                fence()
                if not page:
                    if state.get('notion_create_uncertain', bool(state.get('notion_retry_after'))):
                        raise Conflict('Notion create result remains uncertain; retry to reconcile the original page')
                    if notes_url is None:
                        notes_url = configured_notes_url(meeting_id)
                        state = save(notes_url=notes_url)
                    args = (meeting_id, {**delivery_payload, 'notes_url': notes_url}, attendees, transcript)
                    prepare = getattr(providers, 'prepare_notion', None)
                    submit = prepare(*args, **destination) if prepare else partial(providers.create_notion, *args, **destination)
                    # Private destination checks and immutable archive preparation
                    # have completed. A lost response from submission is ambiguous.
                    save(notion_retry_after=clock() + 60, notion_create_uncertain=True)
                    attempted.add('notion_retry_after')
                    try:
                        page = submit()
                    except ProviderRejected as exc:
                        save(notion_create_uncertain=False, notion_retry_after=clock() + exc.retry_after)
                        attempted.discard('notion_retry_after')
                        raise
                    fence()
                    if not page or not page.get('page_id') or not page.get('url'):
                        raise ProviderPending('Notion result is uncertain; retry to reconcile')
                state = save(notion=page, notion_create_uncertain=False)

            def verify_page():
                if not file_in_notion:
                    return None
                verify_link = getattr(providers, 'verify_notion_with_notes_url', None)
                if verify_link:
                    return verify_link(page, meeting_id, transcript, notes_url, **destination)
                providers.verify_notion(page, meeting_id, transcript)

            legacy_email = not state.get('notes_published') and any(
                field in state for field in ('email_started_at', 'email', 'email_create_uncertain', 'email_retry_after'))
            archived_url = verify_page()
            fence()
            if notes_url is None and not legacy_email:
                notes_url = archived_url or configured_notes_url(meeting_id)
                state = save(notes_url=notes_url)
            route = state.get('route')
            if file_in_notion and private_archive_only():
                # Private archives are created in place. The general route adapter can move pages.
                route = {'kind':'private'}
                if state.get('route') != route or state.get('route_verified') is not True:
                    state = save(route=route, route_verified=True, route_retry_after=0)
            elif not file_in_notion and route != {'kind':'reel'}:
                # Do not let a previous client route trigger Notion writes or task
                # handoffs after automatic filing has been disabled.
                route = {'kind':'reel'}
                state = save(route=route, route_verified=True, route_retry_after=0)
            if not file_in_notion and not route:
                route = {'kind': 'reel'}
                state = save(route=route, route_verified=True)
            people = [email for email in attendees if not email.endswith('@resource.calendar.google.com')]
            if file_in_notion and len(people) == 2 and all(is_internal_email(email) for email in people):
                if not route or route.get('kind') not in ('private', 'one_on_one'):
                    route = {'kind':'private'}
                    state = save(route=route, route_verified=False, route_retry_after=0)
            if route is None:
                choose_calendar_route = getattr(providers, 'choose_calendar_route', None)
                if calendar_context and choose_calendar_route:
                    route = choose_calendar_route(title, attendees, calendar_context)
                if route is None:
                    route = providers.choose_route(title, attendees, payload['calendar'] is None)
                state = save(route=route)
            if file_in_notion and not private_archive_only() and not state.get('route_verified'):
                if state.get('route_retry_after', 0) > clock():
                    raise Conflict('Notion routing is still settling; retry shortly')
                save(route_retry_after=clock() + 60)
                attempted.add('route_retry_after')
                providers.apply_route(page, route, meeting_id, delivery_payload, attendees)
                fence()
                verify_page()
                state = save(route_verified=True)
            # A draft or send attempt from the old service may contain a Notion
            # link. Reconcile a proven send, but never send or replace its draft.
            if legacy_email:
                existing = providers.find_email(meeting_id, since=state.get('email_started_at', 0))
                fence()
                if not existing or existing.get('state') != 'sent' or not existing.get('provider_message_id'):
                    raise ProviderPending('Legacy email attempt requires reconciliation before delivery')
                receipt = {'verified':True, 'page_id':page['page_id'], 'url':page['url'], 'recipients':recipients, 'email_status':'confirmed', 'route':route['kind'], 'suppressed_duplicate':False}
                save(email=existing, email_create_uncertain=False, receipt=receipt)
                return receipt
            ends = [item.get('end') for item in payload['segments'] if isinstance(item.get('end'), (int, float)) and not isinstance(item.get('end'), bool)]
            import math
            duration = max((value for value in ends if math.isfinite(value) and value >= 0), default=0)
            note = {'id':meeting_id, 'title':title, 'started_at':payload['started_at'],
                    'attendees':attendees, 'recipients':recipients, 'duration_seconds':duration,
                    'summary':payload['summary'], 'transcript_status':'complete', 'notes_url':notes_url,
                    'route':route['kind'], 'segments':payload['segments'], 'transcript_text':transcript}
            fence()
            publish_shared_note(store, note, owner, recording_id, fence)
            fence()
            if not state.get('notes_published'):
                state = save(notes_published=True)
            submit_followups = getattr(providers, 'submit_followups', None)
            if calendar_context and route['kind'] == 'client' and submit_followups and 'followup_actions' not in state:
                tasks = [item['task'].strip() for item in followup_items or []
                         if isinstance(item, dict) and isinstance(item.get('task'), str) and item['task'].strip()]
                if tasks:
                    state = save(followup_actions=tasks)
            email = state.get('email') or {}
            if email.get('state') != 'sent':
                email_updates = {}
                if sender and 'email_sender' not in state:
                    email_updates.update(email_sender=sender, email_transport=transport)
                if 'email_started_at' not in state:
                    # A fixed lower bound survives arbitrarily late recovery.
                    # Older unresolved receipts lack it, so scan all dates.
                    email_updates['email_started_at'] = (0 if email or state.get('email_create_uncertain')
                                                        or state.get('email_retry_after') else clock())
                if email_updates:
                    state = save(**email_updates)
                if resend:
                    # The timestamp predates the first request. Leave room for the request
                    # timeout before the provider's 24-hour idempotency window expires.
                    if clock() >= state['email_started_at'] + 24 * 60 * 60 - 60:
                        raise ProviderPending('Resend recap requires reconciliation before retry')
                    message = recap_message(recap_recipients, title, payload['summary'], notes_url,
                                            providers.message_id(meeting_id), blind_copy_owner=blind_copy_owner)
                    email = resend.send(meeting_id, recap_recipients, message)
                else:
                    existing = providers.find_email(meeting_id, since=state['email_started_at'])
                    fence()
                    if existing and existing.get('state') == 'sent':
                        email = existing
                    else:
                        draft_id = (existing or {}).get('provider_draft_id') or email.get('provider_draft_id')
                        if not draft_id:
                            if state.get('email_create_uncertain', bool(state.get('email_retry_after'))):
                                raise Conflict('Gmail draft result remains uncertain; retry to reconcile the original draft')
                            save(email_retry_after=clock() + 60, email_create_uncertain=True)
                            attempted.add('email_retry_after')
                            message = recap_message(recap_recipients, title, payload['summary'], notes_url,
                                            providers.message_id(meeting_id), blind_copy_owner=blind_copy_owner)
                            try:
                                draft_id = providers.create_draft(meeting_id, message)
                            except ProviderRejected:
                                save(email_create_uncertain=False, email_retry_after=0)
                                attempted.discard('email_retry_after')
                                raise
                            if not draft_id:
                                raise ProviderPending('Gmail draft result is uncertain; retry to reconcile')
                            state = save(email={'state':'draft', 'provider_draft_id':draft_id}, email_create_uncertain=False)
                        if (state.get('email') or {}).get('provider_draft_id') != draft_id:
                            state = save(email={'state':'draft', 'provider_draft_id':draft_id}, email_create_uncertain=False)
                        fence()
                        # Never replace this draft after a send ambiguity. Its stable
                        # ID either sends once or is gone; reconcile the sent mail.
                        email = providers.send_draft(meeting_id, draft_id)
                        fence()
                        if not email or email.get('state') != 'sent' or not email.get('provider_message_id'):
                            raise ProviderPending('Gmail send result is uncertain; retry to reconcile')
                state = save(email=email, email_create_uncertain=False)
            if submit_followups and route['kind'] == 'client' and calendar_context and state.get('followup_actions') and not state.get('followups_accepted'):
                if not email.get('provider_message_id'):
                    raise ProviderPending('Gmail send result is uncertain; retry to reconcile')
                fence()
                accepted = submit_followups(owner=owner, calendar_context=calendar_context, meeting_id=meeting_id,
                                            notion_page_id=page['page_id'], notion_url=page['url'],
                                            action_items=state['followup_actions'], transcript=transcript)
                fence()
                if accepted is True:
                    state = save(followups_accepted=True)
                elif accepted is not None:
                    raise ProviderPending('Follow-up handoff is unconfirmed; retry to reconcile')
            receipt = {'verified':True, 'page_id':page['page_id'], 'url':page['url'], 'recipients':recipients, 'email_status':'confirmed', 'route':route['kind'], 'suppressed_duplicate':False, 'notes_url':notes_url}
            if state.get('slack_retry_eligible') and slack is not None and notes_url:
                receipt['slack_retry_pending'] = True
            save(receipt=receipt)
            if slack is not None and notes_url and not defer_slack and (not retry_slack or state.get('slack_retry_eligible')):
                try:
                    outcome = send_slack_recaps(slack, note, state, save, fence, clock, deadline, retryable=retry_slack)
                    updated = {**receipt, 'slack': outcome}
                    if retry_slack:
                        updated['slack_retry_pending'] = slack_incomplete(outcome)
                    save(receipt=updated)
                    receipt = updated
                except Exception:
                    logger.warning('Reel Slack recap interrupted (%s)', meeting_id)
            return receipt
    finally:
        # A failed request releases only its own lease. A crashed/killed worker
        # retains its 660s lease, longer than the hard process timeout.
        state, generation = store.load(key)
        if state and state.get('lease_token') == token and state.get('lease_until', 0) > clock():
            # A returned ambiguous operation gets two full transport timeouts
            # to become query-visible, measured after its response/failure.
            for field, completed in [('notion_retry_after', bool(state.get('notion'))), ('route_retry_after', state.get('route_verified')), ('email_retry_after', (state.get('email') or {}).get('state') == 'sent')]:
                if field in attempted and not completed:
                    state[field] = max(state[field], clock() + 60)
            state['lease_until'] = clock()
            store.cas(key, state, generation)


def slack_incomplete(outcome):
    return any(outcome.get(key, 0) for key in ('retryable', 'not_attempted', 'unconfirmed'))


def retry_saved_slack(store, key, recording_key, receipt, note, slack, clock, deadline):
    """Claim only the original new delivery; old receipts never acquire a retry."""
    import uuid
    state, generation = store.load(key)
    if (not state or state.get('recording_key') != recording_key
            or state.get('receipt', {}).get('slack_retry_pending') is not True
            or state.get('lease_until', 0) > clock()):
        return receipt
    token = uuid.uuid4().hex
    state.update(lease_token=token, lease_until=clock() + 660)
    try:
        store.cas(key, state, generation)
    except Exception as exc:
        from google.api_core.exceptions import PreconditionFailed
        if isinstance(exc, PreconditionFailed):
            return receipt
        raise
    def fence():
        current, _ = store.load(key)
        if clock() + 30 >= deadline or not current or current.get('lease_token') != token or current.get('lease_until', 0) <= clock() + 30:
            raise Conflict('Delivery claim expired; retry this recording')
        return current
    def save(**updates):
        fence()
        result = checkpoint(store, key, token, clock(), updates)
        fence()
        return result
    try:
        outcome = send_slack_recaps(slack, note, fence(), save, fence, clock, deadline, retryable=True)
        updated = {**receipt, 'slack': outcome, 'slack_retry_pending': slack_incomplete(outcome)}
        save(receipt=updated)
        receipt = updated
    except Exception:
        logger.warning('Reel Slack recap retry interrupted (%s)', note['id'])
    finally:
        current, generation = store.load(key)
        if current and current.get('lease_token') == token and current.get('lease_until', 0) > clock():
            current['lease_until'] = clock()
            store.cas(key, current, generation)
    return receipt


def send_slack_recaps(slack, note, state, save, fence, clock, deadline, *, retryable=False):
    """Use the note's existing access list and checkpoint each optional DM."""
    def request(operation, *args):
        fence()
        try:
            return operation(*args)
        except SlackError as exc:
            if exc.uncertain or exc.code not in {'ratelimited', 'rate_limited'} or not 0 < exc.retry_after <= 2:
                raise
            time.sleep(exc.retry_after)
            fence()
            return operation(*args)

    message = slack_recap_message(note['title'], note['summary'], note['notes_url'])
    results = dict(state.get('slack_dms', {}))
    counts = Counter()
    recipients = note['recipients']
    for index, email in enumerate(recipients):
        if deadline - clock() < 90:
            counts['not_attempted'] += len(recipients) - index
            break
        if not is_internal_email(email):
            counts['unmatched'] += 1
            continue
        fence()
        previous = results.get(email, {})
        status = previous.get('status')
        if retryable and status == 'retryable':
            status = None
        if status and status != 'posting':
            counts[status] += 1
            continue
        client_msg_id = str(uuid5(NAMESPACE_URL, f"reel:slack:{note['id']}:{email}"))
        timestamp = None
        try:
            if not status:
                channel = request(slack.resolve_dm, email)
                if channel:
                    previous = {'status': 'posting', 'channel': channel, 'started_at': clock()}
                    results[email] = previous
                    save(slack_dms=results)
                    status = 'posting'
                    timestamp = request(slack.post_dm, channel, message, client_msg_id)
                else:
                    status = 'unmatched'
        except SlackError as exc:
            logger.warning('Reel Slack recap request failed (%s)', exc.code)
            if status != 'posting' or not exc.uncertain:
                status = ('retryable' if retryable and exc.code in {'transport_failure', 'unexpected_http_status', 'ratelimited', 'rate_limited'} else 'failed')
        if status == 'posting' and not timestamp:
            fence()
            try:
                timestamp = slack.find_dm(previous['channel'], client_msg_id, max(0, previous['started_at'] - 5))
            except SlackError as exc:
                logger.warning('Reel Slack recap readback failed (%s)', exc.code)
        if timestamp:
            status = 'sent'
        elif status == 'posting':
            status = 'unconfirmed'
        results[email] = (previous if retryable and status == 'unconfirmed' else
                          {'status': status, **({'ts': timestamp} if timestamp else {})})
        save(slack_dms=results)
        counts[status] += 1
    if any(counts[name] for name in ('failed', 'not_attempted', 'unconfirmed')):
        logger.warning('Reel Slack recap incomplete (%s): %s', note['id'], dict(counts))
    return dict(counts)
