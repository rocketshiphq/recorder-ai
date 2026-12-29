import io
from unittest.mock import Mock

import httplib2
import pytest
from google.api_core.exceptions import PreconditionFailed
from googleapiclient.errors import HttpError

from attendee_copy import CopyConflict, DriveCopy, RecipientUnavailable, deliver_copy


class Store:
    def __init__(self):
        self.rows = {}

    def load(self, key):
        row, generation = self.rows.get(key, (None, 0))
        return (dict(row) if row is not None else None), generation

    def cas(self, key, row, expected):
        _, generation = self.load(key)
        if expected != generation:
            raise PreconditionFailed('conflict')
        self.rows[key] = (dict(row), generation + 1)


class Drive:
    def __init__(self):
        self.recipients = []
        self.fail_once = True
        self.uploads = 0
        self.domain_shared = False

    def file_id(self):
        return 'drive-file-id'

    def upload(self, file_id, source, title, mime, fence, allowed):
        self.uploads += 1

    def permissions(self, file_id, allowed):
        if self.domain_shared:
            raise CopyConflict('Recording copy does not have private attendee access')
        assert set(self.recipients) <= set(allowed)
        return set(self.recipients)

    def ensure_reader(self, file_id, email, allowed, *, reconcile_only=False):
        assert email in allowed
        if email not in self.recipients:
            self.recipients.append(email)
        if self.fail_once:
            self.fail_once = False
            raise CopyConflict('ambiguous permission response')


def test_drive_resumable_upload_handles_progress_without_redirect(monkeypatch):
    from calendar_meetings import GoogleCalendarFactory
    from googleapiclient.http import MediaIoBaseUpload

    credentials = Mock()
    credentials.with_subject.return_value = Mock(universe_domain='googleapis.com')
    monkeypatch.setattr(GoogleCalendarFactory, '_credentials', Mock(return_value=credentials))
    drive = DriveCopy('owner@example.test')
    transport = drive.drive._http.http
    assert transport.timeout == 25
    assert 308 not in transport.redirect_codes
    assert 302 in transport.redirect_codes

    chunk = 256 * 1024
    media = MediaIoBaseUpload(io.BytesIO(b'x' * (chunk + 1)), mimetype='audio/wav',
                              chunksize=chunk, resumable=True)
    request = drive.drive.files().create(body={'id': 'copy-id'}, media_body=media)
    responses = Mock(side_effect=[
        (httplib2.Response({'status': '200', 'location': 'https://example.test/upload'}), b''),
        (httplib2.Response({'status': '308', 'range': f'bytes=0-{chunk - 1}'}), b''),
        (httplib2.Response({'status': '200'}), b'{"id":"copy-id"}'),
    ])
    monkeypatch.setattr(transport, 'request', responses)
    progress, result = request.next_chunk()
    assert result is None and progress.resumable_progress == chunk
    assert request.next_chunk()[1] == {'id': 'copy-id'}
    assert responses.call_args.kwargs['headers']['Content-Range'] == f'bytes {chunk}-{chunk}/{chunk + 1}'


@pytest.mark.parametrize('existing', [False, True])
@pytest.mark.parametrize('access', ['private', 'domain', 'wrong_owner'])
def test_drive_upload_checks_private_permissions_on_created_and_existing_files(existing, access):
    drive = DriveCopy.__new__(DriveCopy)
    drive.owner = 'owner@example.test'
    drive.drive = Mock()
    files = drive.drive.files.return_value
    metadata = files.get.return_value.execute
    if existing:
        metadata.return_value = {'id': 'copy-id', 'mimeType': 'audio/mp4', 'size': '9'}
    else:
        metadata.side_effect = HttpError(httplib2.Response({'status': '404'}), b'{}')
        files.create.return_value.next_chunk.return_value = (None, {'id': 'copy-id'})
    reader = 'attendee@example.test'
    file_owner = 'unexpected@example.test' if access == 'wrong_owner' else drive.owner
    permissions = [{'type': 'user', 'role': 'owner', 'emailAddress': file_owner}]
    if existing:
        permissions.append({'type': 'user', 'role': 'reader', 'emailAddress': reader})
    if access == 'domain':
        permissions.append({'type': 'domain', 'role': 'reader', 'allowFileDiscovery': False})
    acl = drive.drive.permissions.return_value
    acl.list.return_value.execute.return_value = {'permissions': permissions}
    media = Mock(return_value=io.BytesIO(b'recording'))
    if access != 'private':
        with pytest.raises(CopyConflict, match='does not have private attendee access'):
            drive.upload('copy-id', media, 'Review', 'audio/mp4', Mock(), [reader])
    else:
        drive.upload('copy-id', media, 'Review', 'audio/mp4', Mock(), [reader])
    acl.list.assert_called_once()
    acl.create.assert_not_called()
    acl.delete.assert_not_called()
    files.delete.assert_not_called()
    if existing:
        media.assert_not_called()
        files.create.assert_not_called()
    else:
        media.assert_called_once()
        files.create.assert_called_once()
        assert files.create.call_args.kwargs['ignoreDefaultVisibility'] is True


@pytest.mark.parametrize('finalized', [False, True])
def test_saved_copy_is_not_reported_as_delivered_if_permissions_become_non_private(finalized):
    store = Store()
    drive = Drive()
    drive.fail_once = False
    source = {'owner': 'owner@example.test', 'recording_id': 'recording', 'generation': 1}
    recipient = 'attendee@example.test'
    kwargs = dict(source=source, resolve=lambda: ([recipient], [], 'conference'), drive=drive,
                  open_media=Mock(), title='Review', mime='audio/mp4', clock=lambda: 0, recheck=not finalized)
    assert deliver_copy(store, 'occurrence', **kwargs)['status'] == 'delivered'
    drive.domain_shared = True
    with pytest.raises(CopyConflict, match='does not have private attendee access'):
        deliver_copy(store, 'occurrence', **kwargs)
    assert drive.uploads == 1
    assert drive.recipients == [recipient]


def test_only_verified_attendees_get_the_copy_and_retry_does_not_repeat_a_grant():
    store = Store()
    drive = Drive()
    source = {'owner': 'owner@example.test', 'recording_id': 'local-copy', 'generation': 1}
    kwargs = dict(source=source, resolve=lambda: (['owner@example.test', 'present@outside.example'], ['anonymous'], 'conference-a'),
                  drive=drive, open_media=lambda: None, title='Review', mime='audio/mp4', clock=lambda: 0)
    with pytest.raises(CopyConflict):
        deliver_copy(store, 'occurrence-a', **kwargs)
    receipt = deliver_copy(store, 'occurrence-a', **kwargs)
    assert receipt == {'status': 'partially_delivered', 'delivered_count': 1, 'unresolved_count': 1,
                       'unidentified_endpoint_count': 1, 'refused_count': 0}
    assert drive.recipients == ['present@outside.example']
    assert drive.uploads == 1
    assert deliver_copy(store, 'occurrence-a', **kwargs) == receipt
    assert drive.uploads == 1
    assert deliver_copy(store, 'occurrence-a', **{**kwargs, 'source': {**source, 'recording_id': 'cloud-copy'}}) == receipt
    assert drive.uploads == 2


def test_no_verified_recipient_creates_no_drive_copy():
    store = Store()
    source = {'owner': 'owner@example.test', 'recording_id': 'local-copy', 'generation': 1}
    receipt = deliver_copy(store, 'occurrence-b', source=source, resolve=lambda: ([], ['anonymous'], 'conference-b'),
                           drive=None, open_media=lambda: None, title='Review', mime='audio/mp4', clock=lambda: 0)
    assert receipt == {'status': 'no_verified_attendees', 'delivered_count': 0, 'unresolved_count': 1,
                       'unidentified_endpoint_count': 1, 'refused_count': 0}


def test_unidentified_endpoints_and_refused_grants_are_reported_separately(monkeypatch):
    from attendee_copy import _attendance_unavailable

    store = Store()
    drive = Drive()
    drive.fail_once = False
    source = {'owner': 'owner@example.test', 'recording_id': 'take', 'generation': 1}
    emails = ['present@example.test', 'refused@example.test']
    unidentified = ['unidentified_participant'] * 3
    grant = drive.ensure_reader

    def ensure_reader(file_id, email, allowed, **kwargs):
        if email == 'refused@example.test':
            raise RecipientUnavailable()
        grant(file_id, email, allowed, **kwargs)

    monkeypatch.setattr(drive, 'ensure_reader', ensure_reader)
    kwargs = dict(source=source, resolve=lambda: (emails, unidentified, 'room'), drive=drive,
                  open_media=Mock(), title='Review', mime='audio/mp4', recheck=True)
    receipt = deliver_copy(store, 'occurrence', **kwargs)
    assert receipt == {'status': 'partially_delivered', 'delivered_count': 1, 'unresolved_count': 4,
                       'unidentified_endpoint_count': 3, 'refused_count': 1, 'retryable': True}
    monkeypatch.setattr('attendee_copy.DriveCopy', lambda owner: drive)
    state, _ = next(iter(store.rows.values()))
    assert _attendance_unavailable(state, 0, 'provider_attendance_unverified') == {
        **{k: v for k, v in receipt.items() if k != 'retryable'}, 'reason': 'provider_attendance_unverified'}
    emails.append('late@example.test')
    unidentified.pop()
    final = deliver_copy(store, 'occurrence', **{**kwargs, 'recheck': False})
    assert final == {'status': 'partially_delivered', 'delivered_count': 2, 'unresolved_count': 3,
                     'unidentified_endpoint_count': 2, 'refused_count': 1}
    assert drive.recipients == ['present@example.test', 'late@example.test']
    assert drive.uploads == 1


def test_audit_late_arrival_joins_same_file_without_resending_and_conflicting_conference_is_rejected():
    store = Store()
    drive = Drive()
    drive.fail_once = False
    source = {'owner': 'owner@example.test', 'recording_id': 'recording', 'generation': 1}
    emails = ['owner@example.test', 'present@outside.example']
    kwargs = dict(source=source, resolve=lambda: (emails, [], 'physical-room'),
                  drive=drive, open_media=lambda: None, title='Review', mime='audio/mp4', clock=lambda: 0)
    early = deliver_copy(store, 'occurrence', **kwargs, recheck=True)
    assert early == {'status': 'delivered', 'delivered_count': 1, 'unresolved_count': 0, 'retryable': True}
    assert drive.recipients == ['present@outside.example']
    late = 'late-report@example.test'
    with pytest.raises(CopyConflict):
        deliver_copy(store, 'occurrence', **{**kwargs, 'resolve': lambda: ([late], [], 'different-room')})
    assert drive.recipients == ['present@outside.example']
    emails.append(late)
    final = deliver_copy(store, 'occurrence', **kwargs)
    assert final == {'status': 'delivered', 'delivered_count': 2, 'unresolved_count': 0}
    assert drive.recipients == ['present@outside.example', late]
    assert drive.uploads == 1


def test_desktop_http_upload_and_cloud_copy_use_real_calendar_identity(monkeypatch):
    import hashlib
    import importlib
    import io
    from pathlib import Path
    import sys
    import types
    from unittest.mock import Mock

    from google.api_core.exceptions import NotFound
    from google.cloud import storage
    from app import create_app
    import attendee_copy

    package = types.ModuleType('canonical_delivery')
    package.__path__ = [str(Path(__file__).resolve().parents[1] / 'delivery-service')]
    monkeypatch.setitem(sys.modules, 'canonical_delivery', package)
    delivery = importlib.import_module('canonical_delivery.app')
    owner, recipient = 'owner@example.test', 'attendee@outside.example'
    monkeypatch.setenv('REEL_ORGANIZATION_DOMAIN', 'example.test')
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', owner)
    monkeypatch.setenv('REEL_FIREBASE_PROJECT', 'synthetic-project')
    monkeypatch.setenv('BOT_BUCKET', 'synthetic-private-upload')
    start, end = '2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z'
    scheduled = {'id': 'calendar-event', 'iCalUID': 'calendar-uid', 'summary': 'Confirmed review',
                 'organizer': {'email': owner}, 'attendees': [{'email': 'missed@example.test'}],
                 'start': {'dateTime': start}, 'end': {'dateTime': end}, 'hangoutLink': 'https://meet.google.com/abc-defg-hij'}
    calendar = Mock()
    calendar.events.return_value.get.return_value.execute.return_value = scheduled
    calendar.events.return_value.list.return_value.execute.return_value = {'items': [scheduled]}
    monkeypatch.setattr(delivery, 'calendar_service', lambda email: calendar)
    observed = []
    verified = [owner, recipient]

    def identities(target):
        observed.append(target)
        assert target['provider_event_id'] == scheduled['id']
        assert target['join_url'] == scheduled['hangoutLink']
        return verified, (), 'conference-identity'

    monkeypatch.setattr(attendee_copy, 'meet_identities', identities)
    drive = Drive()
    drive.fail_once = False
    monkeypatch.setattr(attendee_copy, 'DriveCopy', lambda email: drive)
    store = Store()
    owner_key = 'calendar/' + hashlib.sha256(owner.encode()).hexdigest()
    store.cas(owner_key, {'identity': {'owner_email': owner, 'owner_uid': 'owner-id'},
                          'config': {'enabled': True, 'calendar_ids': ['primary'], 'owner_uid': 'owner-id'}}, 0)

    class Blob:
        def __init__(self, path):
            self.name = path
            self.generation, self.size, self.content_type = 19, 64, 'video/mp4'
            self.uploaded = path.endswith('system-audio.wav')

        def reload(self, **kwargs):
            if not self.uploaded:
                raise NotFound('unuploaded')

        def create_resumable_upload_session(self, **kwargs):
            assert kwargs['if_generation_match'] == 0
            assert kwargs['size'] == 64
            return 'https://storage.googleapis.com/upload/storage/v1/b/synthetic-private-upload/o?uploadType=resumable&upload_id=opaque'

        def download_as_bytes(self, **kwargs):
            assert kwargs['if_generation_match'] == self.generation
            return b'ftyp'

        def open(self, *args, **kwargs):
            return io.BytesIO(b'recording')

        def delete(self, **kwargs):
            assert kwargs['if_generation_match'] == self.generation
            self.uploaded = False

    blobs = {}
    bucket = types.SimpleNamespace(blob=lambda path, **kwargs: blobs.setdefault(path, Blob(path)))
    monkeypatch.setattr(storage, 'Client', lambda: types.SimpleNamespace(bucket=lambda name: bucket))
    claims = {'sub': 'owner-id', 'email': owner, 'email_verified': True,
              'iss': 'https://securetoken.google.com/synthetic-project', 'aud': 'synthetic-project'}
    client = create_app(auth_verifier=lambda _token: claims, store=store).test_client()
    headers = {'Authorization': 'Bearer synthetic'}
    post = lambda data: client.post('/calendar/attendee-copy', json=data, headers=headers)
    request = {'recording_id': 'ee5ecec6-e403-4163-8f95-b503e3648c40',
               'calendar': {'calendar_id': 'primary', 'event_id': scheduled['id'], 'occurrence_start': start}}
    assert client.post('/calendar/attendee-copy', json=request).status_code == 401
    prepared = post({**request, 'action': 'prepare', 'size': 64, 'content_type': 'video/mp4'})
    assert prepared.status_code == 200 and prepared.json['status'] == 'upload_required', prepared.json
    assert set(prepared.json) == {'status', 'upload_url'}
    assert 'no-store' in prepared.headers['Cache-Control']
    assert drive.uploads == 0
    next(iter(blobs.values())).uploaded = True
    assert post({**request, 'action': 'prepare', 'size': 64, 'content_type': 'video/mp4'}).json == {'status': 'uploaded'}
    completed = post({**request, 'action': 'complete'})
    assert completed.json == {'status': 'delivered', 'delivered_count': 1, 'unresolved_count': 0, 'retryable': True,
                              'retry_after_seconds': 60}
    assert post({**request, 'action': 'prepare', 'size': 64, 'content_type': 'video/mp4'}).json == {'status': 'uploaded'}
    assert post({**request, 'action': 'complete'}).json == completed.json
    assert not next(iter(blobs.values())).uploaded
    assert drive.recipients == [recipient]
    assert drive.uploads == 1
    assert 'missed@example.test' in observed[0]['participant_roster']
    assert post({**request, 'recording_id': 'wrong', 'action': 'complete'}).status_code == 400

    calendar_id = hashlib.sha256(f'primary\0{scheduled["id"]}\0{start}'.encode()).hexdigest()
    event = {'id': calendar_id, 'calendar_id': 'primary', 'join_url': scheduled['hangoutLink'], 'start': start,
             'end': end, 'ical_uid': scheduled['iCalUID']}
    record = {'owner_email': owner, 'owner_id': 'owner-id', 'meeting_id': 'a-second-take', 'started_at': start,
              'output_bucket': 'bot-output', 'output_prefix': 'validated-cloud-prefix/', 'audio_generation': 19}
    assert attendee_copy.cloud_copy(store, record, event) == completed.json
    assert drive.uploads == 2
    assert any(path.endswith('system-audio.wav') for path in blobs)
    # A second audit row arrives after the original ACL was confirmed. Retain the
    # same Drive copy even when the cloud media is no longer readable.
    arrived_late = 'another-attendee@example.test'
    verified.append(arrived_late)
    for blob in blobs.values():
        blob.uploaded = False
    refreshed = attendee_copy.cloud_copy(store, record, event)
    assert refreshed['status'] == 'delivered' and refreshed['delivered_count'] == 2
    assert drive.uploads == 2
    assert drive.recipients == [recipient, arrived_late]


def test_attendance_adapter_skips_configured_bot_and_unattended_room_accounts(monkeypatch):
    from contextlib import nullcontext
    from unittest.mock import Mock
    from calendar_meetings import GoogleCalendarFactory
    from google.auth.transport import requests
    import meet_attendance
    from attendee_copy import meet_identities

    monkeypatch.setenv('REEL_ORGANIZATION_DOMAIN', 'example.test')
    monkeypatch.setenv('GDRIVE_IMPERSONATE_EMAIL', 'admin@example.test')
    monkeypatch.setenv('BOT_GOOGLE_ACCOUNT_EMAIL', 'notetaker@example.test')
    monkeypatch.setenv('MEETING_ATTENDEE_COPY_EXCLUDED_EMAILS', ' overflow@example.test ')
    credentials = Mock()
    monkeypatch.setattr(GoogleCalendarFactory, '_credentials', Mock(return_value=credentials))
    monkeypatch.setattr(requests, 'AuthorizedSession', lambda *args, **kwargs: nullcontext(object()))

    def identities(get_json, *, event, unresolved, conference_ids):
        conference_ids.append('room-1')
        return ['notetaker@example.test', 'overflow@example.test', 'room@project.iam.gserviceaccount.com',
                'employee@example.test', 'attendee@outside.example']

    monkeypatch.setattr(meet_attendance, 'verified_audit_emails', identities)
    assert meet_identities({'organizer_email': 'owner@example.test'}) == (
        ['employee@example.test', 'attendee@outside.example'], [], 'room-1')
    credentials.with_subject.assert_called_once_with('admin@example.test')
