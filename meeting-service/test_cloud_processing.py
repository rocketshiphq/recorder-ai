import io
import json
import sys
import types
import uuid
import wave

import pytest
from google.api_core.exceptions import NotFound, PreconditionFailed

import cloud_processing as processing
from calendar_runtime import digest
from test_app import FakeStore


class Bucket:
    def __init__(self):
        self.objects = {}

    def blob(self, name):
        return Blob(self, name)


class Blob:
    def __init__(self, bucket, name):
        self.bucket, self.name = bucket, name

    def reload(self, **kwargs):
        if self.name not in self.bucket.objects:
            raise NotFound('missing')
        self.data, self.generation = self.bucket.objects[self.name]
        self.size = len(self.data)

    def download_as_bytes(self, start=None, end=None, if_generation_match=None, **kwargs):
        self.reload()
        if int(self.generation) != if_generation_match:
            raise PreconditionFailed('changed')
        return self.data[slice(start, None if end is None else end + 1)]

    def upload_from_string(self, data, if_generation_match=None, **kwargs):
        if if_generation_match == 0 and self.name in self.bucket.objects:
            raise PreconditionFailed('exists')
        self.bucket.objects[self.name] = (data.encode() if isinstance(data, str) else data, 1)


@pytest.fixture
def setup(monkeypatch):
    import google.cloud.storage
    import speech
    bucket, store, tasks, deliveries = Bucket(), FakeStore(), [], []
    monkeypatch.setattr(google.cloud.storage, 'Client', lambda: types.SimpleNamespace(bucket=lambda _: bucket))
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: {'text': 'A clear decision', 'model': 'configured-model'})
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: {
        'summary': 'The decision', 'has_meeting_content': True,
        'action_items': [{'owner': 'Sam', 'task': 'Share the decision', 'due': ''}],
    })
    package = types.ModuleType('canonical_delivery')
    package.__path__ = []
    app = types.ModuleType('canonical_delivery.app')
    app.GCSStateStore = lambda _: object()
    app.calendar_service = object()
    app.configured_slack_recaps = lambda: None
    app.CalendarSelectionRequired = type('CalendarSelectionRequired', (Exception,), {})
    app.selected_calendar_ids = lambda store, owner, uid: ('primary',)
    app.deliver = lambda payload, owner, *args, **kw: deliveries.append((payload, owner, kw['followup_items'])) or {'url': 'https://notes'}
    providers = types.ModuleType('canonical_delivery.providers')
    providers.configured_providers = lambda **kwargs: object()
    for name, module in [('canonical_delivery', package), ('canonical_delivery.app', app), ('canonical_delivery.providers', providers)]:
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setenv('DELIVERY_RECEIPTS_BUCKET', 'receipts')
    monkeypatch.setenv('BOT_BUCKET', 'bucket')
    execution, owner, event = str(uuid.uuid4()), 'owner@northwind.example', 'a' * 64
    record = {'execution_id': execution, 'status': 'completed', 'owner_email': owner, 'owner_id': 'uid',
              'event_id': event, 'started_at': '2026-11-16T10:00:00Z', 'title': 'Meeting', 'attendees': [owner],
              'meeting_id': str(uuid.uuid4()), 'output_bucket': 'bucket', 'output_prefix': 'reel-meetings/bot/' + digest('uid') + '/' + execution + '/',
              'audio_generation': 1}
    store.cas('executions/' + execution, record, 0)
    store.cas('calendar/' + digest(owner), {'identity': {'owner_uid': 'uid', 'owner_email': owner}, 'events': {
        event: {'execution_id': execution, 'occurrence_start': record['started_at']}}}, 0)
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(b'\1\0' * 160)
    bucket.objects[record['output_prefix'] + 'system-audio.wav'] = (buf.getvalue(), 1)
    scheduler = types.SimpleNamespace(schedule_processing=lambda *args, **kwargs: tasks.append(args))
    return store, bucket, record, scheduler, tasks, deliveries


def run(setup, now=100):
    store, _, record, scheduler, _, _ = setup
    return processing.process_step(store, record['execution_id'], scheduler, clock=lambda: now)


def test_completed_execution_uses_immutable_transcript_summary_and_calendar_reference(setup):
    store, bucket, record, _, tasks, deliveries = setup
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    assert len(deliveries) == 1
    payload, owner, followups = deliveries[0]
    assert owner == record['owner_email']
    assert payload['summary'] == 'The decision'
    assert payload['segments'][0]['text'] == 'A clear decision'
    assert payload['calendar'] == {'legacy_occurrence_id': record['event_id'], 'occurrence_start': record['started_at']}
    assert followups == [{'owner': 'Sam', 'task': 'Share the decision', 'due': ''}]
    assert 'action_items' not in payload
    assert run(setup) == 'delivered' and len(deliveries) == 1
    assert len(tasks) == 3


def test_removed_calendar_holds_recaps_without_discarding_capture_or_retry_step(setup, monkeypatch):
    import sys
    store, bucket, record, _, tasks, deliveries = setup
    app = sys.modules['canonical_delivery.app']
    original = app.deliver
    def reject(*args, **kwargs):
        raise app.CalendarSelectionRequired()
    monkeypatch.setattr(app, 'deliver', reject)
    for _ in range(3):
        assert run(setup) == 'processing'
    assert run(setup) == 'calendar_selection_required'
    assert run(setup) == 'calendar_selection_required'
    key = 'executions/' + record['execution_id']
    saved, generation = store.load(key)
    assert saved['artifacts']['transcript.txt'] and saved['status'] == 'completed'
    assert not saved['processing_enqueue_needed'] and not saved['processing_lease_until']
    assert deliveries == [] and len(tasks) == 3
    monkeypatch.setattr(app, 'deliver', original)
    saved['processing_status'] = 'processing'
    store.cas(key, saved, generation)
    assert run(setup) == 'delivered' and len(deliveries) == 1


@pytest.mark.parametrize('changed', [False, True])
def test_caption_labels_survive_saved_transcript_summary_and_delivery(setup, monkeypatch, changed):
    import speech
    store, bucket, record, _, _, deliveries = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved.update(provider='meet', captions_generation=4,
                 attendee_names={record['owner_email']: 'Avery Stone'})
    store.cas(key, saved, gen)
    name = record['output_prefix'] + 'captions.json'
    artifact = {'schema_version': 1, 'execution_id': record['execution_id'], 'provider': 'meet',
                'status': 'captured', 'turns': [{'start': 0, 'end': .009, 'text': 'A clear decision',
                'speaker_name': 'avery stone', 'source': 'google_meet_caption'}]}
    bucket.objects[name] = (json.dumps(artifact).encode(), 4)
    summary_turns = []
    def summarize(text, *args, **kwargs):
        assert text == 'A clear decision'
        assert kwargs.get('meet_captions') == (None if changed else artifact['turns'])
        summary_turns.extend(kwargs['speaker_turns'])
        return {'summary': 'The decision', 'has_meeting_content': True}
    monkeypatch.setattr(speech, 'summarize_text', summarize)
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    transcript = json.loads(bucket.objects[record['output_prefix'] + 'transcript.json'][0])
    assert transcript['segments'][0]['speaker_name'] == 'avery stone'
    assert transcript['segments'][0]['speaker_roster_name'] == 'Avery Stone'
    assert bucket.objects[record['output_prefix'] + 'transcript.txt'][0].endswith(b'\n\n[00:00:00] Avery Stone: A clear decision')
    # Later revisions or a caption upload cannot rewrite an immutable transcript.
    if changed:
        bucket.objects[name] = (json.dumps(artifact).encode(), 5)
    assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    assert summary_turns == transcript['segments'] == deliveries[0][0]['segments']


@pytest.mark.parametrize('failure', ['missing', 'changed', 'wrong_execution', 'wrong_provider', 'oversize'])
def test_unusable_captions_preserve_audio_and_unnamed_delivery(setup, failure):
    store, bucket, record, _, _, deliveries = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved.update(provider='meet', captions_generation=4)
    store.cas(key, saved, gen)
    artifact = {'schema_version': 1, 'execution_id': record['execution_id'], 'provider': 'meet',
                'status': 'captured', 'turns': [{'start': 0, 'end': .009, 'text': 'A clear decision',
                'speaker_name': 'Avery', 'source': 'google_meet_caption'}]}
    if failure == 'wrong_execution': artifact['execution_id'] = str(uuid.uuid4())
    if failure == 'wrong_provider': artifact['provider'] = 'teams'
    if failure != 'missing':
        bucket.objects[record['output_prefix'] + 'captions.json'] = (
            b' ' * (2 * 1024 * 1024 + 1) if failure == 'oversize' else json.dumps(artifact).encode(),
            5 if failure == 'changed' else 4)
    for _ in range(3): assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    assert deliveries[0][0]['segments'] == [{'start': 0, 'end': .01, 'text': 'A clear decision',
                                           'speaker_attribution': 'unavailable', 'speaker_coverage': 0.0}]
    assert bucket.objects[record['output_prefix'] + 'transcript.txt'][0].startswith(
        b'Speaker identification unavailable for this recording.\n\n[00:00:00] Speaker unknown:')


@pytest.mark.parametrize('source, expected_name', [
    ('record', 'Recorded Name'), ('event', 'Calendar Name'), ('legacy', None),
])
def test_attendee_hints_use_execution_snapshot_or_legacy_calendar_context(setup, monkeypatch, source, expected_name):
    import speech

    store, _, record, _, _, deliveries = setup
    owner = record['owner_email']
    if source != 'legacy':
        key = 'calendar/' + digest(owner)
        state, generation = store.load(key)
        state['events'][record['event_id']]['attendee_names'] = {owner: 'Calendar Name'}
        store.cas(key, state, generation)
    if source == 'record':
        key = 'executions/' + record['execution_id']
        saved, generation = store.load(key)
        saved['attendee_names'] = {owner: 'Recorded Name'}
        store.cas(key, saved, generation)
    keywords, summary_calls = [], []

    def transcribe(wav, language, title, hints, previous):
        keywords.extend(hints)
        return {'text': 'A clear decision'}

    def summarize(text, title, attendees, *, attendee_names, default_owner=None):
        summary_calls.append((attendees, attendee_names))
        return {'summary': 'The decision', 'has_meeting_content': True}

    monkeypatch.setattr(speech, 'transcribe_audio', transcribe)
    monkeypatch.setattr(speech, 'summarize_text', summarize)
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    expected = {owner: expected_name} if expected_name else None
    assert summary_calls == [([owner], expected)]
    assert keywords == speech.attendee_keywords([owner], expected)
    assert keywords
    assert 'attendee_names' not in deliveries[0][0]


@pytest.mark.parametrize('additions', [{'bo@northwind.example': 'Bo Novak'}, {}])
def test_directory_hints_are_frozen_once_before_transcription(setup, monkeypatch, additions):
    import calendar_runtime
    import speech

    store, _, record, _, _, deliveries = setup
    owner = record['owner_email']
    bo = 'bo@northwind.example'
    event_key = 'calendar/' + digest(owner)
    state, generation = store.load(event_key)
    state['events'][record['event_id']].update(calendar_id='primary', provider_event_id='provider-event',
                                             participant_roster=[owner, bo])
    store.cas(event_key, state, generation)
    execution_key = 'executions/' + record['execution_id']
    saved, generation = store.load(execution_key)
    saved.update(provider='meet', attendees=[owner, bo], attendee_names={owner: 'Calendar Owner'})
    store.cas(execution_key, saved, generation)
    lookups, keywords, summaries = [], [], []

    def directory_lookup(record, event, names):
        lookups.append(names)
        return additions

    def transcribe(wav, language, title, hints, previous):
        keywords.extend(hints)
        return {'text': 'A clear decision'}

    def summarize(text, title, attendees, *, attendee_names, default_owner=None):
        summaries.append(attendee_names)
        return {'summary': 'The decision', 'has_meeting_content': True}

    monkeypatch.setattr(calendar_runtime, 'directory_attendee_names', directory_lookup)
    monkeypatch.setattr(speech, 'transcribe_audio', transcribe)
    monkeypatch.setattr(speech, 'summarize_text', summarize)
    expected = {owner: 'Calendar Owner', **additions}
    assert run(setup) == 'processing'
    saved, _ = store.load(execution_key)
    assert saved['attendee_names'] == {owner: 'Calendar Owner'}
    assert saved['processing_attendee_names'] == expected
    assert keywords == speech.attendee_keywords([owner, bo], expected)
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    assert lookups == [{owner: 'Calendar Owner'}]
    assert summaries == [expected]
    assert deliveries[0][0]['attendees'] == [owner, bo]
    assert 'processing_attendee_names' not in deliveries[0][0]


def test_existing_transcription_steps_do_not_fetch_directory_names(setup, monkeypatch):
    import calendar_runtime

    assert run(setup) == 'processing'
    monkeypatch.setattr(calendar_runtime, 'directory_attendee_names',
                        lambda *_: pytest.fail('must not re-enrich historical processing steps'))
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'delivered'


def test_cloud_chunk_records_actual_transcription_model(setup):
    _, bucket, record, *_ = setup
    assert run(setup) == 'processing'
    chunk = json.loads(bucket.objects[record['output_prefix'] + 'processing/chunk-0000.json'][0])
    assert chunk['model'] == 'configured-model'


def test_empty_speech_never_summarizes_or_delivers(setup, monkeypatch):
    import speech
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: {'text': ''})
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: pytest.fail('must not summarize silence'))
    assert run(setup) == 'processing'
    assert run(setup) == 'no_speech'
    assert setup[-1] == []


def test_changed_audio_and_wrong_owner_fail_before_inference(setup, monkeypatch):
    import speech
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: pytest.fail('must not transcribe'))
    store, bucket, record, _, _, _ = setup
    name = record['output_prefix'] + 'system-audio.wav'
    bucket.objects[name] = (bucket.objects[name][0], 2)
    with pytest.raises(ValueError, match='changed'):
        run(setup)
    saved, gen = store.load('executions/' + record['execution_id'])
    saved['processing_lease_until'] = 0
    store.cas('executions/' + record['execution_id'], saved, gen)
    state, gen = store.load('calendar/' + digest(record['owner_email']))
    state['identity']['owner_uid'] = 'other'
    store.cas('calendar/' + digest(record['owner_email']), state, gen)
    with pytest.raises(ValueError, match='owner'):
        run(setup)


def test_active_lease_prevents_concurrent_work(setup):
    store, _, record, _, _, _ = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved['processing_lease_until'] = 200
    store.cas(key, saved, gen)
    with pytest.raises(RuntimeError, match='already'):
        run(setup)
    assert setup[-1] == []


def test_delivery_retry_reuses_identical_summary(setup, monkeypatch):
    import canonical_delivery.app as delivery_app
    import speech
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    calls = []
    def failing(payload, *args, **kwargs):
        calls.append(payload)
        raise RuntimeError('uncertain provider response')
    monkeypatch.setattr(delivery_app, 'deliver', failing)
    with pytest.raises(RuntimeError):
        run(setup)
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: pytest.fail('summary must not be regenerated'))
    monkeypatch.setattr(delivery_app, 'deliver', lambda payload, *a, **k: calls.append(payload) or {'url': 'https://notes'})
    store, _, record, scheduler, _, _ = setup
    assert processing.process_step(store, record['execution_id'], scheduler, clock=lambda: 1000) == 'delivered'
    assert calls[0] == calls[1]


def test_stale_execution_never_processes(setup):
    store, _, record, _, _, _ = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved['status'] = 'recording'
    store.cas(key, saved, gen)
    with pytest.raises(ValueError, match='unavailable for processing'):
        run(setup)


def test_exact_digital_silence_skips_speech_provider(setup, monkeypatch):
    import speech
    store, bucket, record, _, _, deliveries = setup
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wav:
        wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(16000); wav.writeframes(b'\0\0' * 160)
    bucket.objects[record['output_prefix'] + 'system-audio.wav'] = (buf.getvalue(), 1)
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: pytest.fail('digital silence must skip ASR'))
    assert run(setup) == 'processing'
    assert run(setup) == 'no_speech'
    assert deliveries == []


def test_malformed_artifact_prefix_is_rejected(setup):
    store, _, record, _, _, _ = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved['output_prefix'] = 'other/'
    store.cas(key, saved, gen)
    with pytest.raises(ValueError, match='artifact'):
        run(setup)


def test_enqueue_failure_after_commit_retries_next_stage(setup):
    store, _, record, _, _, deliveries = setup
    scheduler = types.SimpleNamespace(schedule_processing=lambda *args: (_ for _ in ()).throw(RuntimeError('queue unavailable')))
    with pytest.raises(RuntimeError, match='queue unavailable'):
        processing.process_step(store, record['execution_id'], scheduler, clock=lambda: 100)
    assert store.load('executions/' + record['execution_id'])[0]['processing_step'] == 1
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    assert len(deliveries) == 1



def test_three_short_retries_cannot_outlive_processing_lease(setup):
    store, _, record, scheduler, _, _ = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved['processing_lease_until'] = 760
    store.cas(key, saved, gen)
    for retry_time in (105, 135, 165):
        with pytest.raises(RuntimeError, match='already'):
            processing.process_step(store, record['execution_id'], scheduler, clock=lambda: retry_time)
    assert processing.process_step(store, record['execution_id'], scheduler, clock=lambda: 761) == 'processing'


def test_oversized_transcript_is_downloadable_without_summary_or_delivery(setup, monkeypatch):
    import speech
    store, bucket, record, _, _, deliveries = setup
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: {'text': 'x' * 200001})
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: pytest.fail('oversized transcript must not summarize'))
    assert run(setup) == 'processing'
    assert run(setup) == 'transcript_too_long'
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['notion_status'] == 'transcript_too_long'
    assert saved['artifacts']['transcript.txt'] and saved['artifacts']['transcript.json']
    assert bucket.objects[record['output_prefix'] + 'transcript.txt'][0].endswith(b'x' * 200001)
    assert deliveries == []


def test_duration_limit_includes_three_minute_shutdown_allowance():
    import struct
    class Audio:
        generation = 1
        def __init__(self, seconds):
            self.size = seconds * 32000 + 44
        def reload(self, **kwargs): pass
        def download_as_bytes(self, **kwargs):
            return b'RIFF' + struct.pack('<I', self.size - 8) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 1, 16000, 32000, 2, 16) + b'data' + struct.pack('<I', self.size - 44)
    assert processing.audio_layout(Audio(10980), 1)[1] == 10980 * 32000
    with pytest.raises(ValueError, match='Invalid'):
        processing.audio_layout(Audio(10981), 1)


def test_explicit_browser_capture_delivers_owner_only(setup):
    store, _, record, _, _, deliveries = setup
    key = 'calendar/' + digest(record['owner_email'])
    state, gen = store.load(key)
    event = state['events'][record['event_id']]
    event.pop('occurrence_start')
    event.update(calendar_id='browser', start=record['started_at'])
    store.cas(key, state, gen)
    for _ in range(3): assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    assert deliveries[0][0]['calendar'] is None
    assert deliveries[0][1] == record['owner_email']


def test_calendar_occurrence_cannot_fall_back_to_manual(setup):
    store, _, record, _, _, _ = setup
    key = 'calendar/' + digest(record['owner_email'])
    state, gen = store.load(key)
    event = state['events'][record['event_id']]
    event.pop('occurrence_start')
    event['start'] = record['started_at']
    store.cas(key, state, gen)
    with pytest.raises(ValueError, match='occurrence'):
        run(setup)


def test_sweep_recovers_stage_enqueue_after_committed_progress(setup):
    from calendar_runtime import reconcile_processing
    store, _, record, scheduler, tasks, _ = setup
    failed_scheduler = types.SimpleNamespace(schedule_processing=lambda *args: (_ for _ in ()).throw(RuntimeError('queue unavailable')))
    with pytest.raises(RuntimeError):
        processing.process_step(store, record['execution_id'], failed_scheduler, clock=lambda: 100)
    key = 'executions/' + record['execution_id']
    assert store.load(key)[0]['processing_enqueue_needed'] is True
    store.prefix = ''
    store.bucket = types.SimpleNamespace(list_blobs=lambda prefix, **kwargs: [types.SimpleNamespace(name=key + '.json')])
    assert reconcile_processing(store, scheduler) == (1, 0)
    saved, _ = store.load(key)
    assert saved['processing_step'] == 1 and saved['processing_enqueue_needed'] is False
    assert tasks == [(record['execution_id'],)]


def test_browser_calendar_name_does_not_convert_calendar_event_to_manual(setup):
    store, _, record, _, _, _ = setup
    key = 'calendar/' + digest(record['owner_email'])
    state, gen = store.load(key)
    event = state['events'][record['event_id']]
    event.pop('occurrence_start')
    event.update(calendar_id='browser', provider_event_id='calendar-instance', start=record['started_at'])
    store.cas(key, state, gen)
    with pytest.raises(ValueError, match='occurrence'):
        run(setup)


def test_review_required_preserves_transcript_and_never_delivers_or_requeues(setup, monkeypatch):
    import speech
    from calendar_runtime import enqueue_processing
    store, bucket, record, scheduler, tasks, deliveries = setup
    calls = []
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: calls.append(1) or {'summary': '', 'has_meeting_content': False})
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'review_required'
    saved, gen = store.load('executions/' + record['execution_id'])
    assert saved['notion_status'] == 'review_required' and saved['has_meeting_content'] is False
    assert saved['artifacts']['transcript.txt'] and saved['artifacts']['transcript.json']
    assert bucket.objects[record['output_prefix'] + 'transcript.txt'][0].endswith(b'Speaker unknown: A clear decision')
    assert json.loads(bucket.objects[record['output_prefix'] + 'processing/summary.json'][0])['has_meeting_content'] is False
    assert not saved['processing_enqueue_needed'] and deliveries == [] and len(calls) == 1
    saved['processing_enqueue_needed'] = True
    store.cas('executions/' + record['execution_id'], saved, gen)
    task_count = len(tasks)
    assert not enqueue_processing(store, record['execution_id'], scheduler)
    assert run(setup) == 'review_required' and len(tasks) == task_count and deliveries == [] and len(calls) == 1


def test_legacy_cached_summary_never_bypasses_review(setup):
    store, bucket, record, _, _, deliveries = setup
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    name = record['output_prefix'] + 'processing/summary.json'
    bucket.objects[name] = (json.dumps({'summary': 'Old summary'}).encode(), 1)
    assert run(setup) == 'review_required'
    assert deliveries == []


def test_legacy_cached_summary_cannot_deliver_from_later_step(setup):
    store, bucket, record, _, _, deliveries = setup
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    name = record['output_prefix'] + 'processing/summary.json'
    bucket.objects[name] = (json.dumps({'summary': 'Old summary'}).encode(), 1)
    assert run(setup) == 'review_required'
    assert deliveries == []


def test_cached_acknowledgement_summary_is_held_for_review(setup, monkeypatch):
    import speech
    store, bucket, record, _, _, deliveries = setup
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: {'text': 'Okay.'})
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: {'summary': 'Acknowledged.', 'has_meeting_content': True})
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'review_required'
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['has_meeting_content'] is False and saved['notion_status'] == 'review_required'
    assert saved['artifacts']['transcript.txt'] and not saved['artifacts'].get('summary.json')
    assert bucket.objects[record['output_prefix'] + 'transcript.txt'][0].endswith(b'Speaker unknown: Okay.')
    assert json.loads(bucket.objects[record['output_prefix'] + 'processing/summary.json'][0])['has_meeting_content'] is True
    assert deliveries == []


def test_cached_acknowledgement_cannot_deliver_from_later_step(setup, monkeypatch):
    import speech
    store, bucket, record, _, _, deliveries = setup
    monkeypatch.setattr(speech, 'transcribe_audio', lambda *args: {'text': 'Okay.'})
    monkeypatch.setattr(speech, 'summarize_text', lambda *args, **kwargs: {'summary': 'Acknowledged.', 'has_meeting_content': True})
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    name = record['output_prefix'] + 'processing/summary.json'
    bucket.objects[name] = (json.dumps({'summary': 'Acknowledged.', 'has_meeting_content': True}).encode(), 1)
    assert run(setup) == 'review_required'
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['notion_status'] == 'review_required' and deliveries == []

def test_cloud_delivery_uses_slack_and_retries_without_retranscribing(setup, monkeypatch):
    app = sys.modules['canonical_delivery.app']
    slack = object()
    monkeypatch.setattr(app, 'configured_slack_recaps', lambda: slack, raising=False)
    calls = []
    def deliver(payload, owner, *args, **kwargs):
        calls.append(kwargs)
        return {'url': 'https://notes', 'slack_retry_pending': len(calls) == 1}
    monkeypatch.setattr(app, 'deliver', deliver)
    for _ in range(3): assert run(setup) == 'processing'
    assert run(setup) == 'delivered'
    store, _, record, _, _, _ = setup
    key = 'executions/' + record['execution_id']
    saved, _ = store.load(key)
    assert saved['notion_status'] == 'delivered' and saved['slack_retry_pending']
    assert run(setup) == 'delivered'  # duplicate task before the retry window is a no-op
    assert len(calls) == 1
    assert run(setup, now=160) == 'delivered'
    saved, _ = store.load(key)
    assert saved['notion_status'] == 'delivered' and not saved['slack_retry_pending']
    assert len(calls) == 2 and all(c['slack'] is slack and c['retry_slack'] for c in calls)


def test_cloud_slack_unresolved_is_bounded_and_primary_delivery_stays_delivered(setup, monkeypatch):
    app = sys.modules['canonical_delivery.app']
    monkeypatch.setattr(app, 'configured_slack_recaps', lambda: object())
    monkeypatch.setattr(app, 'deliver', lambda *args, **kwargs: {'url': 'https://notes', 'slack_retry_pending': True})
    for _ in range(3): assert run(setup) == 'processing'
    for now in (100, 160, 220, 280): assert run(setup, now=now) == 'delivered'
    store, _, record, _, _, _ = setup
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['notion_status'] == 'delivered'
    assert saved['slack_retry_status'] == 'unresolved'
    assert not saved['slack_retry_pending'] and not saved['processing_enqueue_needed']

def test_slack_retry_provider_outage_never_reverts_delivery(setup, monkeypatch):
    app = sys.modules['canonical_delivery.app']
    monkeypatch.setattr(app, 'configured_slack_recaps', lambda: object())
    calls = []
    def deliver(*args, **kwargs):
        calls.append(1)
        if len(calls) == 1:
            return {'url': 'https://notes', 'slack_retry_pending': True}
        raise RuntimeError('offline')
    monkeypatch.setattr(app, 'deliver', deliver)
    for _ in range(3): assert run(setup) == 'processing'
    for now in (100, 160, 220, 280): assert run(setup, now=now) == 'delivered'
    store, _, record, _, _, _ = setup
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['notion_status'] == 'delivered' and saved['notion_url'] == 'https://notes'
    assert saved['slack_retry_status'] == 'unresolved' and not saved['slack_retry_pending']


def test_slack_retry_outbox_uses_delay_and_preserves_primary_status(setup, monkeypatch):
    app = sys.modules['canonical_delivery.app']
    monkeypatch.setattr(app, 'configured_slack_recaps', lambda: object())
    monkeypatch.setattr(app, 'deliver', lambda *args, **kwargs: {'url': 'https://notes', 'slack_retry_pending': True})
    store, _, record, _, _, _ = setup
    scheduled = []
    scheduler = types.SimpleNamespace(schedule_processing=lambda *args, **kwargs: scheduled.append((args, kwargs)))
    for _ in range(4): assert processing.process_step(store, record['execution_id'], scheduler, clock=lambda: 100) in ('processing', 'delivered')
    assert scheduled[-1][1]['delay_seconds'] == 60
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['processing_status'] == saved['notion_status'] == 'delivered'


def test_failed_capture_requires_recovery_and_never_delivers_recovered_notes(setup, monkeypatch):
    monkeypatch.setattr('attendee_copy.cloud_copy', lambda *args: pytest.fail('recovery cannot send copies'))
    store, bucket, record, _, _, deliveries = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved.update(status='failed', artifacts={'system-audio.wav': True})
    store.cas(key, saved, gen)
    with pytest.raises(ValueError, match='unavailable for processing'):
        run(setup)
    saved, gen = store.load(key)
    saved.update(recover_partial=True, processing_status='processing', attendee_copy_pending=True)
    store.cas(key, saved, gen)
    assert [run(setup) for _ in range(4)] == ['processing', 'processing', 'processing', 'recovered']
    saved, _ = store.load(key)
    assert saved['status'] == 'failed' and saved['artifacts']['transcript.txt'] and saved['artifacts']['summary.json']
    assert saved['audio_generation'] == 1 and saved['recovery_audio_name'] == 'system-audio.wav'
    assert run(setup) == 'recovered'
    assert json.loads(bucket.objects[record['output_prefix'] + 'summary.json'][0])['partial'] is True
    assert bucket.objects[record['output_prefix'] + 'transcript.txt'][0].startswith(b'Partial meeting transcript')
    assert deliveries == []


def test_public_cloud_capture_finishes_private_notes_without_delivery(setup, monkeypatch):
    store, bucket, record, _, _, deliveries = setup
    monkeypatch.setenv('REEL_ACCOUNT_ACCESS', 'public')
    monkeypatch.delenv('DELIVERY_RECEIPTS_BUCKET', raising=False)
    assert run(setup) == 'processing'
    assert run(setup) == 'processing'
    assert run(setup) == 'private_notes_ready'
    assert run(setup) == 'private_notes_ready'
    saved, _ = store.load('executions/' + record['execution_id'])
    assert saved['artifacts']['summary.json'] is True
    assert json.loads(bucket.objects[record['output_prefix'] + 'summary.json'][0])['has_meeting_content'] is True
    assert deliveries == []


def test_recovery_with_missing_media_reports_audio_unavailable(setup):
    store, _, record, _, _, deliveries = setup
    key = 'executions/' + record['execution_id']
    saved, gen = store.load(key)
    saved.update(status='failed', recover_partial=True, processing_status='processing',
                 artifacts={'recording.mp4': True})
    store.cas(key, saved, gen)
    assert run(setup) == 'audio_unavailable'
    assert run(setup) == 'audio_unavailable'
    assert deliveries == []


def test_recovery_extracts_audio_from_video_without_wav(setup, monkeypatch, tmp_path):
    import shutil
    import subprocess

    if not shutil.which('ffmpeg'):
        pytest.skip('FFmpeg is unavailable')
    _, bucket, record, _, _, _ = setup
    video = tmp_path / 'input.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440',
                    '-t', '1', '-c:a', 'aac', str(video)], check=True)
    bucket.objects[record['output_prefix'] + 'recording.mp4'] = (video.read_bytes(), 9)
    record['artifacts'] = {'recording.mp4': True}
    def download_video(self, filename, **kwargs):
        from pathlib import Path
        Path(filename).write_bytes(self.download_as_bytes(**kwargs))
    def upload_audio(self, filename, **kwargs):
        from pathlib import Path
        self.upload_from_string(Path(filename).read_bytes(), **kwargs)
    monkeypatch.setattr(Blob, 'download_to_filename', download_video, raising=False)
    monkeypatch.setattr(Blob, 'upload_from_filename', upload_audio, raising=False)
    assert processing.recover_audio(bucket, record) == (processing.RECOVERY_AUDIO, 1)
    assert processing.recover_audio(bucket, record) == (processing.RECOVERY_AUDIO, 1)


def test_attendance_reconciliation_runs_when_there_is_no_transcript_and_uses_provider_backoff(setup, monkeypatch):
    import attendee_copy

    store, _, record, scheduler, _, deliveries = setup
    execution = record['execution_id']
    key = 'executions/' + execution
    row, generation = store.load(key)
    row.update(processing_status='no_speech', attendee_copy_pending=True, attendee_copy_started_at=100,
               processing_enqueue_needed=True)
    store.cas(key, row, generation)
    requests = []
    scheduler.schedule_processing = lambda execution_id, **options: requests.append((execution_id, options))
    results = iter([{'status': 'attendance_unavailable', 'retryable': True, 'retry_after_seconds': 900},
                    {'status': 'delivered', 'delivered_count': 2, 'unresolved_count': 0}])
    monkeypatch.setattr(attendee_copy, 'cloud_copy', lambda *args: next(results))

    assert run(setup, now=100) == 'no_speech'
    current, _ = store.load(key)
    assert current['attendee_copy_pending'] and current['attendee_copy_not_before'] == 1000
    assert requests == [(execution, {'delay_seconds': 901})]
    assert run(setup, now=1000) == 'no_speech'
    current, _ = store.load(key)
    assert not current['attendee_copy_pending'] and current['attendee_copy']['delivered_count'] == 2
    assert not deliveries and len(requests) == 1


def test_audio_turns_are_display_only_no_raw_state_or_comparison_in_delivery(setup, monkeypatch):
    import meeting_turns
    monkeypatch.setenv('MEETING_TURN_MODELS', 'test')
    monkeypatch.setattr(meeting_turns, 'timed_transcript', lambda data, text, duration, **kw: (
        [{'text': text, 'speaker_label': 'Speaker 1', 'start': 0, 'end': duration,
          'label_source': 'audio', 'caption_alternative': 'private'}], 'sensitive-vector'))
    _, bucket, record, _, _, deliveries = setup
    for _ in range(4):
        run(setup)
    turn = deliveries[0][0]['segments'][0]
    assert turn['speaker_source'] == 'audio' and turn['speaker_name'] == 'Speaker 1'
    assert 'speaker_match' not in turn and 'caption_alternative' not in turn
    assert 'sensitive-vector' not in str(bucket.objects)


def test_spoken_section_uses_pcm_end_and_preserves_last_quiet_sample(monkeypatch):
    import meeting_turns
    monkeypatch.setenv('MEETING_TURN_MODELS', 'test')
    monkeypatch.setattr(meeting_turns, 'audio_word_starts', lambda wav, text, duration: [0.2, 0.7])
    for sample in (b'\x01\0', b'\0\x01'):
        pcm = b'\0\0' * 15999 + sample + b'\0\0' * 16000 * 95
        assert processing.speech_section(1, pcm, b'', 'Still speaking', True) == {
            'start': 300, 'end': 302, 'text': 'Still speaking', 'timing': [300.2, 300.7]}
    monkeypatch.setattr(meeting_turns, 'audio_word_starts', lambda *args: 1 / 0)
    assert processing.speech_section(0, b'\1\0' * 32000, b'', 'Keep this', True) == {
        'start': 0, 'end': 2, 'text': 'Keep this'}


def test_partial_captions_retain_acoustic_timing_without_bridging_silent_chunks():
    sections = [{'start': 0, 'end': 30, 'text': 'First second third.', 'timing': [11.5, 13.2, 27]},
                {'start': 600, 'end': 620, 'text': 'Back now.', 'timing': [618.5, 619]}]
    doc = {'speaker_attribution': 'partial', 'segments': [
        {'text': 'First second ', 'speaker_name': 'Avery Stone'}, {'text': 'third.'}, {'text': 'Back now.'}]}
    processing.apply_word_timing(doc, sections)
    assert [(s['start'], s['end']) for s in doc['segments']] == [(11.5, 27), (27, 30), (618.5, 620)]
    assert doc['word_starts'] == [[11.5, 13.2], [27], [618.5, 619]]
    assert 'speaker_name' not in doc['segments'][1]
    for text in ['The wrong text', 'First second third. Back later.']:
        other = {'speaker_attribution': 'partial', 'segments': [{'text': text}]}
        processing.apply_word_timing(other, sections)
        assert 'word_starts' not in other
