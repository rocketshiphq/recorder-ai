import hashlib
import json
from unittest.mock import Mock

import pytest

import shared_transcripts as worker

OWNER = {'ownerUid': 'test', 'recordingNonce': 'a' * 32}
SID = 'r2' + hashlib.sha256(('reel-owner-v2:test:' + 'a'*32).encode()).hexdigest()[:38]
PREFIX = 'reel/v/' + SID + '/'
NAME = PREFIX + 'meta.json'


def metadata():
    return dict(id=SID, app='Reel (web)', status='ready', transcriptStatus='pending',
                transcriptSource='cloud', playback={'mp4': True}, linkPreviewAllowed=True,
                locked=False, durationSeconds=60)


@pytest.mark.parametrize('change', [
    {'locked': True}, {'trim': {'start': 0, 'end': 5}}, {'expiresAt': '2030-02-01'},
    {'transcriptStatus': 'ready'}, {'transcriptStatus': 'failed'}, {'transcriptStatus': 'none'},
    {'app': 'Mac'}, {'status': 'recording'}, {'playback': {'hls': True}},
    {'transcriptSource': None}, {'linkPreviewAllowed': False}
])
def test_skip(change):
    assert not worker.eligible({**metadata(), **change}, SID)


def test_backfill_requires_explicit_request():
    d = metadata()
    del d['transcriptSource']
    assert not worker.eligible(d, SID)
    assert worker.eligible(d, SID, True)


@pytest.fixture
def fixture(monkeypatch):
    bucket = Mock()
    files = {}
    writes = []

    def make(path):
        obj = Mock(name=path, generation=7, metageneration=1, size=400, metadata=OWNER.copy())
        obj.name = path

        def upload(body, **kwargs):
            assert kwargs['if_generation_match'] == (7 if path == NAME else 0)
            writes.append(path[len(PREFIX):])
            obj.download_as_bytes.return_value = body
            files[path] = obj
        obj.upload_from_string.side_effect = upload
        return obj
    for name in (NAME, PREFIX + 'video.mp4'):
        files[name] = make(name)
    files[NAME].download_as_bytes.return_value = json.dumps(metadata())
    bucket.get_blob.side_effect = files.get
    bucket.blob.side_effect = make
    transcribe = Mock(return_value={'text': 'Hello', 'segments': [{'text': 'Hello'}]})
    monkeypatch.setattr(worker, 'transcribe_video', transcribe)
    return bucket, files, writes, transcribe


def test_complete_then_duplicate(fixture):
    b, files, writes, transcribe = fixture
    assert worker.process(b, NAME, 7) == 'ready'
    assert writes == ['transcript.json', 'transcript.txt', 'meta.json']
    assert worker.process(b, NAME, 7) == 'skipped'
    assert transcribe.call_count == 1


def test_deleted_during_processing(fixture):
    b, files, writes, transcribe = fixture
    def remove(*args):
        del files[NAME]
        return {'text': 'hello', 'segments': []}
    transcribe.side_effect = remove
    assert worker.process(b, NAME, 7) == 'superseded'
    assert not writes


def test_duplicate_or_changed_owner(fixture):
    b, files, writes, transcribe = fixture
    assert worker.process(b, NAME, 6) == 'superseded'
    files[PREFIX+'video.mp4'].metadata['ownerUid'] = 'different'
    assert worker.process(b, NAME, 7) == 'unavailable'
    assert not writes and not transcribe.called


def test_provider_retry(fixture):
    b, files, writes, transcribe = fixture
    transcribe.side_effect = RuntimeError()
    for _ in range(4):
        with pytest.raises(RuntimeError):
            worker.process(b, NAME, 7)
    assert worker.process(b, NAME, 7) == 'failed'
    assert worker.process(b, NAME, 7) == 'skipped'
    assert writes == ['meta.json']
