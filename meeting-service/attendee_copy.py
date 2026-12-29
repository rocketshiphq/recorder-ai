"""Private recording copies shared through verified Google Meet identities."""

import hashlib
import json
import logging
import math
import os
import re
import time
import uuid
from datetime import datetime
from urllib.parse import urlsplit

from google.api_core.exceptions import NotFound, PreconditionFailed
from reel_organization import is_internal_email, public_account_access


MAX_MEDIA_BYTES = 8 * 1024**3
MEDIA_TYPES = {'audio/mp4': '.m4a', 'video/mp4': '.mp4', 'audio/wav': '.wav'}
COPY_LEASE_SECONDS = 660
AUDIT_SETTLE_SECONDS = 24 * 60 * 60
ACL_RECONCILE_SECONDS = 75
logger = logging.getLogger(__name__)


class CopyConflict(Exception):
    """The safe result is to retry and reconcile the same recording."""


class RecipientUnavailable(Exception):
    """Drive refused a reader permission for this address."""


def _key(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(',', ':')).encode()).hexdigest()


def _status(name, **details):
    return {'status': name, **details}


def _delivery_key(occurrence, owner, recording_id):
    return 'attendee-copy/recording/' + _key(occurrence, owner, recording_id)


def audit_retry_delay(first_seen, now):
    elapsed = max(0, now - first_seen)
    if elapsed < 5 * 60:
        return 60
    if elapsed < 30 * 60:
        return 5 * 60
    if elapsed < 2 * 60 * 60:
        return 15 * 60
    return 60 * 60


def _audit_window(store, key, clock=time.time):
    state, generation = store.load(key)
    if state is None:
        state = {'first_seen': clock()}
        store.cas(key, state, generation)
    now = clock()
    remaining = max(0, math.ceil(AUDIT_SETTLE_SECONDS - (now - state['first_seen'])))
    wait = min(audit_retry_delay(state['first_seen'], now), remaining)
    return state, wait


def _retry_result(result, wait):
    if not wait:
        return result
    return {**result, 'retryable': True, 'retry_after_seconds': wait}


def _verify_saved_permissions(state, drive):
    readers = drive.permissions(state['file_id'], state['recipients'])
    if not set(state.get('delivered', ())) <= readers:
        raise CopyConflict('Previously delivered Drive reader access could not be verified')


def _saved_receipt(state, drive):
    if state.get('file_id'):
        _verify_saved_permissions(state, drive)
    return state['receipt']


def _recipient_status(delivered, unidentified, refused):
    """Count anonymous Meet endpoints separately from confirmed Drive refusals."""
    unresolved = unidentified + refused
    if not delivered:
        status = 'no_verified_attendees'
    else:
        status = 'partially_delivered' if unresolved else 'delivered'
    result = _status(status, delivered_count=delivered, unresolved_count=unresolved)
    if unresolved:
        result.update(unidentified_endpoint_count=unidentified, refused_count=refused)
    return result


def _attendance_unavailable(state, wait, reason):
    delivered = len(state.get('delivered', ()))
    if delivered:
        _verify_saved_permissions(state, DriveCopy(state['source']['owner']))
        # An unavailable audit is a failed lookup, not another unidentified attendee.
        refused = len(state.get('unavailable', ()))
        unidentified = state.get('unidentified_endpoint_count')
        if unidentified is None:
            # Older delivery records did not retain the most recent attendance counts.
            result = _status('partially_delivered', delivered_count=delivered, unresolved_count=refused,
                             refused_count=refused)
        else:
            result = _recipient_status(delivered, unidentified, refused)
        return _retry_result({**result, 'status': 'partially_delivered', 'reason': reason}, wait)
    return _retry_result(_status('attendance_unavailable', reason=reason), wait)


def deliver_copy(store, occurrence, *, source, resolve, drive, open_media, title, mime, clock=time.time,
                 recheck=False):
    """Bind one media copy per take and reconcile its private recipient grants."""
    owner = source['owner']
    key = _delivery_key(occurrence, owner, source['recording_id'])
    state, generation = store.load(key)
    state = state or {}
    if state.get('receipt'):
        return _saved_receipt(state, drive)
    if state.get('lease_until', 0) > clock():
        raise CopyConflict('Recording copy delivery is already in progress')
    if state.get('file_id') and state.get('source') != source:
        raise CopyConflict('Recording bytes changed during delivery')
    token = uuid.uuid4().hex
    state = {**state, 'lease': token, 'lease_until': clock() + COPY_LEASE_SECONDS}
    store.cas(key, state, generation)

    def fence():
        row, version = store.load(key)
        if not row or row.get('lease') != token or row.get('lease_until', 0) < clock() + 40:
            raise CopyConflict('Recording copy claim expired')
        return row, version

    def save(**fields):
        row, version = fence()
        updated = {**row, **fields}
        store.cas(key, updated, version)
        return updated

    try:
        emails, unresolved, conference_id = resolve()
        if state.get('conference_id') and state['conference_id'] != conference_id:
            raise CopyConflict('Google reporting identified a different conference')
        recipients = sorted((set(emails) - {owner}) | set(state.get('recipients', ())))
        if not recipients:
            result = _recipient_status(0, len(unresolved), 0)
            if recheck:
                return {**result, 'retryable': True}
            save(receipt=result)
            return result
        file_id = state.get('file_id')
        if not file_id:
            fence()
            file_id = drive.file_id()
        state = save(source=source, file_id=file_id, recipients=recipients, conference_id=conference_id,
                     unidentified_endpoint_count=len(unresolved))
        if state.get('uploaded'):
            _verify_saved_permissions(state, drive)
        else:
            drive.upload(file_id, open_media, title, mime, fence, recipients)
            state = save(uploaded=True)
        delivered, unavailable = list(state.get('delivered', [])), list(state.get('unavailable', []))
        grant_attempt = state.get('grant_attempt') or {}
        for email in recipients:
            if email in delivered or email in unavailable:
                continue
            fence()
            # After an ambiguous send, let Drive settle and read back its ACL
            # before another notification is permitted.
            reconcile_only = grant_attempt.get('email') == email and grant_attempt.get('until', 0) > clock()
            if not reconcile_only:
                save(grant_attempt={'email': email, 'until': clock() + ACL_RECONCILE_SECONDS})
            try:
                drive.ensure_reader(file_id, email, recipients, reconcile_only=reconcile_only)
                delivered.append(email)
            except RecipientUnavailable:
                unavailable.append(email)
            save(delivered=delivered, unavailable=unavailable, grant_attempt=None)
        receipt = _recipient_status(len(delivered), len(unresolved), len(unavailable))
        if recheck:
            return {**receipt, 'retryable': True}
        save(receipt=receipt)
        return receipt
    finally:
        row, version = store.load(key)
        if row and row.get('lease') == token:
            try:
                store.cas(key, {**row, 'lease_until': clock()}, version)
            except PreconditionFailed:
                pass


class DriveCopy:
    def __init__(self, owner):
        from googleapiclient.http import build_http
        from calendar_meetings import GoogleCalendarFactory
        from google_auth_httplib2 import AuthorizedHttp
        from googleapiclient.discovery import build

        self.owner = owner.lower()
        credential = GoogleCalendarFactory._credentials(['https://www.googleapis.com/auth/drive.file']).with_subject(owner)
        # Drive returns 308 Resume Incomplete between chunks, without a redirect URL.
        transport = build_http()
        transport.timeout = 25
        self.drive = build('drive', 'v3', cache_discovery=False,
                           http=AuthorizedHttp(credential, http=transport))

    def file_id(self):
        ids = self.drive.files().generateIds(count=1, space='drive').execute().get('ids')
        if not isinstance(ids, list) or len(ids) != 1 or not ids[0]:
            raise CopyConflict('Drive could not reserve the recording copy')
        return ids[0]

    def upload(self, file_id, open_media, title, mime, fence, allowed):
        from googleapiclient.errors import HttpError
        from googleapiclient.http import MediaIoBaseUpload

        files = self.drive.files()
        try:
            existing = files.get(fileId=file_id, fields='id,mimeType,trashed,size').execute()
        except HttpError as exc:
            if exc.resp.status != 404:
                raise
        else:
            if existing.get('mimeType') == mime and not existing.get('trashed') and int(existing.get('size', 0)) > 0:
                self.permissions(file_id, allowed)
                return
            raise CopyConflict('Existing Drive recording copy is invalid')
        with open_media() as stream:
            media = MediaIoBaseUpload(stream, mimetype=mime, chunksize=16 * 1024**2, resumable=True)
            create = files.create(body={'id': file_id, 'name': title + MEDIA_TYPES[mime],
                                        'mimeType': mime, 'writersCanShare': False}, media_body=media,
                                  ignoreDefaultVisibility=True, fields='id')
            result = None
            while result is None:
                fence()
                _, result = create.next_chunk()
            if result.get('id') != file_id:
                raise CopyConflict('Drive returned an unexpected recording copy')
        self.permissions(file_id, ())

    def permissions(self, file_id, allowed):
        collection = self.drive.permissions()
        found, page_token = set(), None
        has_owner = False
        for _ in range(10):
            page = collection.list(fileId=file_id, pageToken=page_token, pageSize=100,
                                   fields='nextPageToken,permissions(type,role,emailAddress,deleted)').execute()
            for permission in page.get('permissions', []):
                if permission.get('deleted') is True:
                    continue
                email = (permission.get('emailAddress') or '').lower()
                if permission.get('type') == 'user' and permission.get('role') == 'owner' and email == self.owner:
                    has_owner = True
                    continue
                if permission.get('type') != 'user' or permission.get('role') != 'reader' or email not in allowed:
                    raise CopyConflict('Recording copy does not have private attendee access')
                found.add(email)
            page_token = page.get('nextPageToken')
            if not page_token:
                if has_owner:
                    return found
                break
        raise CopyConflict('Drive recording permissions could not be verified')

    def ensure_reader(self, file_id, email, allowed, *, reconcile_only=False):
        from googleapiclient.errors import HttpError

        if email in self.permissions(file_id, allowed):
            return
        if reconcile_only:
            raise CopyConflict('Google Drive recipient notification is being reconciled')
        first_name = re.split(r'[._+\-]', email.split('@', 1)[0])[0].capitalize()
        try:
            self.drive.permissions().create(fileId=file_id,
                body={'type': 'user', 'role': 'reader', 'emailAddress': email},
                sendNotificationEmail=True,
                emailMessage=f'Hi {first_name},\n\nYour Notetaker AI recording is ready. Sign in with the address this invitation was sent to.',
                fields='id').execute()
        except HttpError as exc:
            if exc.resp.status not in (400, 403):
                raise
            # A user or outside organization may reject Drive invitations.
            # Recheck access before recording that Google refused this address.
            if email not in self.permissions(file_id, allowed):
                try:
                    reasons = {e.get('reason') for e in json.loads(exc.content).get('error', {}).get('errors', [])}
                except (ValueError, TypeError, AttributeError):
                    reasons = set()
                if reasons & {'invalidSharingRequest', 'notFound', 'domainPolicy', 'sharingOutsideDomainNotAllowed'}:
                    raise RecipientUnavailable() from None
                raise
        if email not in self.permissions(file_id, allowed):
            raise CopyConflict('Drive reader access could not be verified')


def supported_account(owner):
    return not public_account_access() and is_internal_email(owner)


def meeting_target(store, owner, owner_id, reference, *, pinned=None):
    from calendar_meetings import normalize_event
    from meet_attendance import isolated_calendar_series
    from canonical_delivery.app import (CalendarSelectionRequired, DeliveryError, calendar_service, canonical_occurrence,
                                        resolve_occurrence, selected_calendar_ids, validate_calendar_reference)

    try:
        validate_calendar_reference(reference)
    except DeliveryError:
        return _status('unsupported')
    ids = selected_calendar_ids(store, owner, owner_id)
    if not ids:
        return _status('attendance_unavailable', retryable=False, reason='calendar_selection_required')
    try:
        calendar = calendar_service(owner)
        calendar_id, event = resolve_occurrence(calendar, reference, ids, owner_email=owner, with_calendar=True)
    except CalendarSelectionRequired:
        return _status('attendance_unavailable', retryable=False, reason='calendar_selection_required')
    except DeliveryError:
        return _status('attendance_unavailable', retryable=False, reason='calendar_occurrence_unverified')
    if event.get('visibility') == 'confidential':
        return _status('unsupported')
    # The common Calendar normalizer checks the invitation, conflicting links,
    # unsupported URLs, and private/no-recording markers. Use the event's start
    # as its reference clock because copies are prepared after recording ends.
    raw_start = (event.get('start') or {}).get('dateTime')
    try:
        started = datetime.fromisoformat(raw_start.replace('Z', '+00:00'))
    except (AttributeError, ValueError):
        return _status('unsupported')
    target = normalize_event(calendar_id, event, owner, now=started)
    if not target or urlsplit(target['join_url']).hostname != 'meet.google.com' or not target.get('participant_roster'):
        return _status('unsupported')
    if not is_internal_email(target['organizer_email']):
        return _status('unsupported', reason='external_organizer')
    if pinned and any(target.get(field) != pinned.get(field) for field in ('join_url', 'start', 'end', 'ical_uid')):
        return _status('attendance_unavailable', retryable=False, reason='calendar_occurrence_changed')
    if selected_calendar_ids(store, owner, owner_id) != ids:
        raise CopyConflict('Calendar selection changed while authorizing the recording copy')
    target.pop('status', None)
    if event.get('recurringEventId'):
        try:
            target['verified_series_id'] = isolated_calendar_series(calendar, calendar_id, event)
        except Exception as exc:
            if getattr(getattr(exc, 'resp', None), 'status', None) not in (403, 404, 410):
                raise
    return {**target, 'occurrence': _key(*canonical_occurrence(event)), 'selected_ids': ids}


def meet_identities(target):
    from calendar_meetings import GoogleCalendarFactory
    from google.auth.transport.requests import AuthorizedSession
    from meet_attendance import AttendanceUnavailable, verified_audit_emails

    subject = (os.getenv('GDRIVE_IMPERSONATE_EMAIL') or os.getenv('MEETING_DIRECTORY_ADMIN', '')).strip().lower()
    if not is_internal_email(target['organizer_email']) or not is_internal_email(subject):
        raise AttendanceUnavailable('The meeting organizer and audit credentials must belong to this Workspace')
    credential = GoogleCalendarFactory._credentials([
        'https://www.googleapis.com/auth/admin.reports.audit.readonly',
    ]).with_subject(subject)
    unresolved, conference_ids = [], []
    with AuthorizedSession(credential, refresh_timeout=10, max_refresh_attempts=0) as session:
        def get_json(url, params):
            response = session.get(url, params=params, timeout=15, allow_redirects=False)
            if response.status_code != 200:
                raise AttendanceUnavailable('Google did not authorize attendance lookup')
            return response.json()
        emails = verified_audit_emails(get_json, event=target, unresolved=unresolved, conference_ids=conference_ids)
    excluded = {address.strip().lower() for address in os.getenv('MEETING_ATTENDEE_COPY_EXCLUDED_EMAILS', '').split(',')}
    excluded.add(os.getenv('BOT_GOOGLE_ACCOUNT_EMAIL', '').strip().lower())
    emails = [address for address in emails if address not in excluded and not address.endswith('.gserviceaccount.com')]
    return emails, unresolved, conference_ids[0]


def _prepare_local_blob(store, owner, owner_id, target, request):
    from google.cloud import storage

    bucket_name = (os.getenv('MEETING_ATTENDEE_COPY_BUCKET') or os.getenv('BOT_BUCKET') or os.getenv('RECEIPT_BUCKET'))
    if not bucket_name:
        return None, None
    recording_id = request['recording_id']
    binding_key = 'attendee-copy/local/' + _key(owner_id, recording_id)
    binding, generation = store.load(binding_key)
    claim = {'owner': owner, 'owner_id': owner_id, 'occurrence': target['occurrence'], 'bucket': bucket_name}
    if binding is None and request['action'] == 'prepare':
        binding = {**claim, 'size': request['size'], 'mime': request['content_type']}
        try:
            store.cas(binding_key, binding, generation)
        except PreconditionFailed:
            binding, _ = store.load(binding_key)
    if (not binding or any(binding.get(k) != v for k, v in claim.items()) or
            (request['action'] == 'prepare' and
             (binding['size'] != request['size'] or binding['mime'] != request['content_type']))):
        raise CopyConflict('Recording upload does not match the saved meeting')
    bucket = storage.Client().bucket(bucket_name)
    blob = bucket.blob('reel-meetings/attendee-copy/' + _key(owner_id) + '/' + recording_id)
    return binding, blob


def _reload_blob(blob):
    try:
        blob.reload(timeout=15, retry=None)
        return True
    except NotFound:
        return False


def local_copy(store, owner, owner_id, request):
    from canonical_delivery.app import selected_calendar_ids
    from meet_attendance import AttendanceUnavailable

    if not supported_account(owner) or request['calendar'] is None:
        return _status('unsupported')
    target = meeting_target(store, owner, owner_id, request['calendar'])
    if 'occurrence' not in target:
        return target
    key = _delivery_key(target['occurrence'], owner, request['recording_id'])
    state, wait = _audit_window(store, key)
    if state.get('receipt') is not None:
        return _saved_receipt(state, DriveCopy(owner) if state.get('file_id') else None)
    try:
        emails, unresolved, conference_id = meet_identities(target)
    except AttendanceUnavailable:
        return _attendance_unavailable(state, wait, 'provider_attendance_unverified')
    if owner not in emails:
        return _attendance_unavailable(state, wait, 'owner_attendance_unverified')
    if not state.get('file_id') and not set(emails) - {owner}:
        return _retry_result(_recipient_status(0, len(unresolved), 0), wait)
    # Once the Drive copy exists, late audit rows only need new permissions.
    # The original private staging object is no longer needed.
    if state.get('uploaded') is True:
        if request['action'] == 'prepare':
            return _status('uploaded')
        if selected_calendar_ids(store, owner, owner_id) != target['selected_ids']:
            raise CopyConflict('Calendar selection changed before the media copy was shared')
        result = deliver_copy(store, target['occurrence'], source=state['source'],
                              resolve=lambda: (emails, unresolved, conference_id), drive=DriveCopy(owner),
                              open_media=None, title=target['title'], mime=state['source']['mime'], recheck=bool(wait))
        return _retry_result(result, wait)
    binding, blob = _prepare_local_blob(store, owner, owner_id, target, request)
    if binding is None:
        return _status('unsupported', reason='copy_storage_unconfigured')
    uploaded = _reload_blob(blob)
    if not uploaded:
        if request['action'] != 'prepare':
            raise CopyConflict('Recording upload is incomplete')
        url = blob.create_resumable_upload_session(content_type=binding['mime'], size=binding['size'],
                                                    if_generation_match=0, timeout=20, retry=None)
        return _status('upload_required', upload_url=url)
    if blob.content_type != binding['mime'] or int(blob.size or 0) != binding['size']:
        raise CopyConflict('Uploaded recording size or type does not match the request')
    if request['action'] == 'prepare':
        return _status('uploaded')
    generation = int(blob.generation)
    if blob.download_as_bytes(start=4, end=7, if_generation_match=generation, timeout=20, retry=None) != b'ftyp':
        raise CopyConflict('Uploaded recording is not valid MP4 media')
    if selected_calendar_ids(store, owner, owner_id) != target['selected_ids']:
        raise CopyConflict('Calendar selection changed before the media copy was shared')
    receipt = deliver_copy(store, target['occurrence'], source={'owner': owner, 'recording_id': request['recording_id'],
                           'generation': generation, 'mime': binding['mime']}, resolve=lambda: (emails, unresolved, conference_id), drive=DriveCopy(owner),
                           open_media=lambda: blob.open('rb', timeout=20, retry=None), title=target['title'],
                           mime=binding['mime'], recheck=bool(wait))
    try:
        blob.delete(if_generation_match=generation, timeout=10, retry=None)
    except Exception:
        logger.warning('Attendee copy temporary media cleanup was not confirmed')
    return _retry_result(receipt, wait)


def cloud_copy(store, record, event):
    from canonical_delivery.app import selected_calendar_ids
    from google.cloud import storage
    from meet_attendance import AttendanceUnavailable

    owner = record['owner_email']
    if not supported_account(owner) or event.get('calendar_id') == 'browser':
        return _status('unsupported')
    reference = {'legacy_occurrence_id': event['id'], 'occurrence_start': record['started_at'],
                 'calendar_id': event.get('calendar_id')}
    target = meeting_target(store, owner, record['owner_id'], reference, pinned=event)
    if 'occurrence' not in target:
        return target
    key = _delivery_key(target['occurrence'], owner, record['meeting_id'])
    state, wait = _audit_window(store, key)
    if state.get('receipt') is not None:
        return _saved_receipt(state, DriveCopy(owner) if state.get('file_id') else None)
    try:
        emails, unresolved, conference_id = meet_identities(target)
    except AttendanceUnavailable:
        return _attendance_unavailable(state, wait, 'provider_attendance_unverified')
    if not state.get('file_id') and not set(emails) - {owner}:
        return _retry_result(_recipient_status(0, len(unresolved), 0), wait)
    if selected_calendar_ids(store, owner, record['owner_id']) != target['selected_ids']:
        raise CopyConflict('Calendar selection changed before the media copy was shared')
    if state.get('uploaded') is True:
        result = deliver_copy(store, target['occurrence'], source=state['source'],
                              resolve=lambda: (emails, unresolved, conference_id), drive=DriveCopy(owner),
                              open_media=None, title=target['title'], mime=state['source']['mime'], recheck=bool(wait))
        return _retry_result(result, wait)
    has_video = record.get('artifacts', {}).get('recording.mp4') is True
    filename, mime = ('recording.mp4', 'video/mp4') if has_video else ('system-audio.wav', 'audio/wav')
    generation_hint = record.get('video_generation' if has_video else 'audio_generation')
    blob = storage.Client().bucket(record['output_bucket']).blob(record['output_prefix'] + filename, generation=generation_hint)
    if not _reload_blob(blob) or not 0 < int(blob.size or 0) <= MAX_MEDIA_BYTES:
        return _status('media_unavailable')
    source = {'owner': owner, 'recording_id': record['meeting_id'], 'generation': int(blob.generation), 'mime': mime}
    result = deliver_copy(store, target['occurrence'], source=source,
                          resolve=lambda: (emails, unresolved, conference_id), drive=DriveCopy(owner),
                          open_media=lambda: blob.open('rb', timeout=20, retry=None), title=target['title'],
                          mime=mime, recheck=bool(wait))
    return _retry_result(result, wait)
