import json
import shutil
import subprocess

import pytest

import shared_speech
import speech


@pytest.fixture
def video(tmp_path):
    if not (shutil.which('ffmpeg') and shutil.which('ffprobe')):
        pytest.skip('FFmpeg and FFprobe are required')

    def make(audio=None):
        path = tmp_path / 'sample.mp4'
        streams = ['-f', 'lavfi', '-i', audio, '-c:a', 'aac'] if audio else []
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi',
                        '-i', 'color=size=32x32:rate=10', *streams,
                        '-c:v', 'mpeg4', '-t', '2.5', str(path)], check=True)
        return path

    return make


def test_chunks_use_the_configured_provider_and_viewer_ranges(video, monkeypatch):
    path = video('sine=frequency=440')
    monkeypatch.setattr(shared_speech, 'CHUNK_SECONDS', 1)
    monkeypatch.setenv('OPENAI_TRANSCRIPTION_MODEL', 'fixture-transcribe')
    monkeypatch.delenv('OPENAI_TRANSCRIPTION_MODEL_FILE', raising=False)
    requests = []
    replies = iter([' Bonjour. ', '  ', 'À bientôt.'])

    def provider(endpoint, *, transport, files):
        assert endpoint == 'audio/transcriptions'
        fields = dict(files)
        assert fields['model'] == (None, 'fixture-transcribe')
        prompt = json.loads(fields['prompt'][1].split('\n', 1)[1])
        requests.append((speech.wav_duration(fields['file'][1]), prompt['previous_text']))
        return {'text': next(replies), 'languages': [{'code': 'fr'}]}

    monkeypatch.setattr(speech, '_provider_call', provider)
    result = shared_speech.transcribe_video(path, 2.5)

    assert result == {'text': 'Bonjour. À bientôt.', 'language': 'fr',
                      'engine': 'OpenAI fixture-transcribe', 'timingGranularity': 'chunk',
                      'segments': [{'start': 0, 'end': 1, 'text': 'Bonjour.'},
                                   {'start': 2, 'end': 2.5, 'text': 'À bientôt.'}]}
    assert requests == [(1, ''), (1, 'Bonjour.'), (.5, 'Bonjour.')]


@pytest.mark.parametrize('audio', [None, 'anullsrc=r=16000:cl=mono'])
def test_no_audio_or_silence_needs_no_provider(video, audio, monkeypatch):
    def unexpected(*args, **kwargs):
        pytest.fail('Audio without samples should skip the provider')

    monkeypatch.setattr(shared_speech, 'transcribe_audio', unexpected)
    result = shared_speech.transcribe_video(video(audio), 2.5)
    assert result['text'] == '' and result['segments'] == []


def test_provider_errors_propagate(video, monkeypatch):
    def fail(*args, **kwargs):
        raise speech.SpeechError('Speech provider is unavailable', 502)

    monkeypatch.setattr(speech, '_provider_call', fail)
    with pytest.raises(speech.SpeechError) as error:
        shared_speech.transcribe_video(video('sine=frequency=440'), 2.5)
    assert error.value.status == 502


def test_provider_can_report_no_speech(video, monkeypatch):
    monkeypatch.setattr(speech, '_provider_call', lambda *args, **kwargs: {'text': ' \n '})
    result = shared_speech.transcribe_video(video('sine=frequency=440'), 2.5)
    assert result['text'] == '' and result['segments'] == []


def test_corrupt_video_is_distinct_from_no_audio(tmp_path):
    if not shutil.which('ffprobe'):
        pytest.skip('FFprobe is required')
    path = tmp_path / 'invalid.mp4'
    path.write_bytes(b'bad video')
    with pytest.raises(speech.SpeechError, match='Could not read video audio') as error:
        shared_speech.transcribe_video(path, 1)
    assert error.value.status == 422


@pytest.mark.parametrize('duration', [None, -1, 0, True, float('nan'), float('inf'), 10801])
def test_rejects_invalid_duration(duration):
    with pytest.raises(speech.SpeechError, match='Invalid recording duration'):
        shared_speech.transcribe_video('unread.mp4', duration)
