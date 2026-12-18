"""Transcribe a local shared-recording MP4 into the viewer's transcript format."""

import io
import math
import os
import subprocess
import wave

from speech import SpeechError, transcribe_audio


SAMPLE_RATE = 16000
CHUNK_SECONDS = 300
MAX_VIDEO_SECONDS = 3 * 60 * 60


def _read_media(command):
    try:
        return subprocess.run(command, check=True, timeout=150, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout
    except OSError:
        raise SpeechError('Video audio processing is unavailable', 503) from None
    except subprocess.TimeoutExpired:
        raise SpeechError('Video audio processing timed out', 503) from None
    except subprocess.CalledProcessError:
        raise SpeechError('Could not read video audio', 422) from None


def _wave_bytes(pcm):
    out = io.BytesIO()
    with wave.open(out, 'wb') as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(SAMPLE_RATE)
        audio.writeframes(pcm)
    return out.getvalue()


def transcribe_video(path, duration_seconds):
    """Use sample-based chunk ranges for speech in a downloaded MP4."""
    if (type(duration_seconds) not in (int, float) or
            not 0 < duration_seconds <= MAX_VIDEO_SECONDS):
        raise SpeechError('Invalid recording duration', 422)

    source = os.path.abspath(path)
    input_format = ['-protocol_whitelist', 'file', '-f', 'mov']
    audio_stream = _read_media(['ffprobe', '-v', 'error', *input_format,
                                '-select_streams', 'a:0', '-show_entries', 'stream=index',
                                '-of', 'csv=p=0', '-i', source])
    segments = []
    engine, language = '', None
    previous_text = ''
    if audio_stream.strip():
        for start in range(0, math.ceil(duration_seconds), CHUNK_SECONDS):
            length = min(CHUNK_SECONDS, duration_seconds - start)
            pcm = _read_media(['ffmpeg', '-nostdin', '-v', 'error', '-xerror', *input_format,
                               '-ss', str(start), '-i', source, '-map', '0:a:0', '-vn',
                               '-af', f'aresample={SAMPLE_RATE}:async=1:first_pts=0',
                               '-t', f'{length:.9f}', '-ac', '1', '-ar', str(SAMPLE_RATE),
                               '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'])
            # Digital silence can accompany an otherwise valid screen recording.
            if not pcm.strip(b'\x00'):
                continue
            result = transcribe_audio(_wave_bytes(pcm), 'en', previous_text=previous_text)
            engine = result['engine']
            text = result['text'].strip()
            if not text:
                continue
            if language is None:
                language = next((item['code'] for item in result['languages'] if item['code']), None)
            end = min(duration_seconds, start + len(pcm) / (2 * SAMPLE_RATE))
            segments.append({'start': start, 'end': end, 'text': text})
            previous_text = text[-1000:]
    return {'text': ' '.join(segment['text'] for segment in segments), 'segments': segments,
            'engine': engine, 'language': language or 'en', 'timingGranularity': 'chunk'}
