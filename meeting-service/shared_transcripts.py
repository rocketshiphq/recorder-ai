"""Private Pub/Sub push handler for completed, openly shared web recordings."""
import hashlib
import json
import os
import re
import tempfile
import time

from flask import Flask, request
from google.api_core.exceptions import NotFound, PreconditionFailed
from google.cloud import storage

from shared_speech import transcribe_video

app = Flask(__name__)
META = re.compile(r'reel/v/(r2[0-9a-f]{38})/meta\.json')
LIMIT = 1024 ** 3


def eligible(data, sid, backfill=False):
    return (data.get('id') == sid and data.get('status') == 'ready'
            and (data.get('transcriptStatus') == 'pending' or (backfill and data.get('transcriptStatus') == 'failed'))
            and (data.get('transcriptSource') == 'cloud' or backfill)
            and str(data.get('app', '')).endswith('(web)')
            and data.get('linkPreviewAllowed') is True and not data.get('trim')
            and data.get('locked') is False and data.get('expiresAt') is None
            and isinstance(data.get('playback'), dict) and data['playback'].get('mp4') is True)


def identity(blob, sid):
    attrs = blob.metadata or {}
    uid, nonce = attrs.get('ownerUid'), attrs.get('recordingNonce')
    if not uid or not nonce or attrs.get('expiresAt'):
        return None
    key = hashlib.sha256(f'reel-owner-v2:{uid}:{nonce}'.encode()).hexdigest()
    if 'r2' + key[:38] == sid:
        return {'ownerUid': uid, 'recordingNonce': nonce}


def read_json(blob):
    if blob.size > 8 * 1024 * 1024:
        raise ValueError('oversize metadata')
    return json.loads(blob.download_as_bytes(if_generation_match=blob.generation))


def process(bucket, name, generation, backfill=False):
    match = META.fullmatch(name)
    if not match:
        return 'ignored'
    sid = match[1]
    prefix = name[:-len('meta.json')]
    meta = bucket.get_blob(name)
    if not meta or meta.generation != generation:
        return 'superseded'
    owner = identity(meta, sid)
    try:
        data = read_json(meta)
    except ValueError:
        return 'invalid'
    if not isinstance(data, dict) or not owner or not eligible(data, sid, backfill):
        return 'skipped'
    video = bucket.get_blob(prefix + 'video.mp4')
    if not video or identity(video, sid) != owner:
        return 'unavailable'
    attrs = meta.metadata.copy()
    if time.time() < int(attrs.get('transcriptLeaseUntil', 0)) <= time.time() + 600:
        return 'busy'
    attempts = int(attrs.get('transcriptAttempts', 0)) + 1
    meta.metadata = dict(attrs, transcriptLeaseUntil=str(int(time.time()) + 580),
                         transcriptAttempts=str(attempts))
    meta.patch(if_generation_match=generation, if_metageneration_match=meta.metageneration)
    created = []

    def current():
        m, v = bucket.get_blob(name), bucket.get_blob(video.name)
        return (m and m.generation == generation and m.metageneration == meta.metageneration
                and v and v.generation == video.generation and identity(v, sid) == owner)

    def finish(status):
        data.update(transcriptStatus=status, transcriptSource='cloud')
        meta.metadata = {k: v for k, v in attrs.items()
                         if k not in ('transcriptLeaseUntil', 'transcriptAttempts')}
        meta.cache_control = 'no-cache'
        meta.upload_from_string(json.dumps(data), content_type='application/json',
                                if_generation_match=generation,
                                if_metageneration_match=meta.metageneration)

    try:
        if not 0 < video.size <= LIMIT:
            raise ValueError('unsupported size')
        existing = bucket.get_blob(prefix + 'transcript.json')
        if existing:
            if identity(existing, sid) != owner:
                raise ValueError('transcript owner changed')
            if (existing.metadata or {}).get('sourceVideoGeneration', str(video.generation)) != str(video.generation):
                raise ValueError('video changed')
            result = read_json(existing)
            if result.get('id') != sid or not isinstance(result.get('segments'), list):
                raise ValueError('unexpected transcript')
        else:
            with tempfile.TemporaryDirectory() as folder:
                path = folder + '/video.mp4'
                video.download_to_filename(path, if_generation_match=video.generation)
                if not current():
                    return 'superseded'
                result = transcribe_video(path, data['durationSeconds'])
            result.update(schemaVersion=1, id=sid, title=data.get('title', ''),
                          createdAt=data.get('createdAt'), durationSeconds=data['durationSeconds'])
        if not current():
            return 'superseded'
        for file, content, content_type in [
                ('transcript.json', json.dumps(result), 'application/json'),
                ('transcript.txt', result['text'], 'text/plain; charset=utf-8')]:
            if not current():
                return 'superseded'
            if bucket.get_blob(prefix + file):
                continue
            blob = bucket.blob(prefix + file)
            blob.metadata = dict(owner, sourceVideoGeneration=str(video.generation))
            blob.cache_control = 'no-cache'
            blob.upload_from_string(content, content_type=content_type, if_generation_match=0)
            created.append(blob)
        if not current():
            return 'superseded'
        status = 'ready' if result['segments'] else 'none'
        finish(status)
        return status
    except Exception:
        if current():
            if attempts >= 5:
                finish('failed')
                print(json.dumps(dict(severity='ERROR', event='transcript_exhausted',
                                      generation=str(generation))), flush=True)
                return 'failed'
            meta.metadata = dict(attrs, transcriptAttempts=str(attempts), transcriptLeaseUntil='0')
            meta.patch(if_generation_match=generation, if_metageneration_match=meta.metageneration)
        raise
    finally:
        # A deletion or access change during publication must not leave public sidecars.
        if created:
            latest = bucket.get_blob(name)
            source = bucket.get_blob(video.name)
            if (not source or source.generation != video.generation or identity(source, sid) != owner
                    or not latest or identity(latest, sid) != owner or
                    (latest.generation != generation and not public_meta(read_json(latest)))):
                for blob in created:
                    try:
                        blob.delete(if_generation_match=blob.generation)
                    except (NotFound, PreconditionFailed):
                        pass


def public_meta(data):
    return (data.get('locked') is False and data.get('expiresAt') is None
            and data.get('linkPreviewAllowed') is True and data.get('status') == 'ready')


@app.post('/')
def notify():
    msg = request.get_json()['message']
    attrs = msg.get('attributes', {})
    name = attrs.get('objectId', '')
    if (attrs.get('eventType') != 'OBJECT_FINALIZE' or
            attrs.get('bucketId') != os.environ['RECORDING_BUCKET'] or not META.fullmatch(name)):
        return '', 204
    gen = int(attrs['objectGeneration'])
    started = time.monotonic()
    try:
        state = process(storage.Client().bucket(attrs['bucketId']), name, gen,
                        attrs.get('backfill') == 'true')
    except Exception as error:
        print(json.dumps(dict(severity='ERROR', event='transcript_retry',
                              generation=str(gen), error=type(error).__name__)), flush=True)
        return '', 503
    print(json.dumps(dict(event='shared_transcript', generation=str(gen), state=state,
                          elapsed=round(time.monotonic()-started, 2))), flush=True)
    return '', 503 if state == 'busy' else 204
