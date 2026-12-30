"""Approximate utterances for mixed audio. Display labels never authorize anything."""
import base64
from collections import Counter
from difflib import SequenceMatcher
from functools import lru_cache
import io
import logging
import os
from pathlib import Path
import re
from threading import Lock
import wave

from speaker_alignment import _valid_display_field, _valid_time, GENERIC_NAMES

# Serialize native inference in the one-worker, multi-threaded meeting service.
_inference = Lock()
logger = logging.getLogger(__name__)


@lru_cache(maxsize=1)
def _models(root):
    import sherpa_onnx as sherpa
    files = Path(root)
    embedding = sherpa.SpeakerEmbeddingExtractorConfig(model=str(files / 'speaker.onnx'), num_threads=1)
    config = sherpa.OfflineSpeakerDiarizationConfig(
        segmentation=sherpa.OfflineSpeakerSegmentationModelConfig(
            pyannote=sherpa.OfflineSpeakerSegmentationPyannoteModelConfig(
                model=str(files / 'segmentation.onnx'), window_shift_ratio=0.25)),
        embedding=embedding, clustering=sherpa.FastClusteringConfig(num_clusters=-1, threshold=0.65),
        min_duration_on=0.4, min_duration_off=0.35)
    if not config.validate():
        raise ValueError('Missing speaker models')
    return (sherpa.OfflineSpeakerDiarization(config), sherpa.SpeakerEmbeddingExtractor(embedding),
            sherpa.OfflineRecognizer.from_nemo_ctc(model=str(files / 'align.onnx'),
                                                   tokens=str(files / 'tokens.txt'), num_threads=1))


def _key(word):
    return re.sub(r'[\W_]+', '', word.casefold())


def _speaker_numbers(extractor, samples, rows, state):
    """Match only within this recording. The caller keeps transient state in memory."""
    import numpy as np
    references = []
    if state:
        raw = base64.b64decode(state, validate=True)
        saved = np.frombuffer(raw, dtype='<f4').reshape(-1, extractor.dim)
        if len(saved) > 16 or not np.isfinite(saved).all() or (np.abs(saved) > 1).any():
            raise ValueError('Invalid audio grouping state')
        references.extend(saved)
    labels, used = {}, set()
    for label in dict.fromkeys(row.speaker for row in rows):
        # A longer example is less sensitive to breath, noise and brief acknowledgements.
        best = max((r for r in rows if r.speaker == label), key=lambda r: r.end - r.start)
        if best.end - best.start < 0.85:
            continue
        stream = extractor.create_stream()
        stream.accept_waveform(16000, samples[max(0, int(best.start * 16000)):int(min(best.end, best.start + 8) * 16000)])
        stream.input_finished()
        if not extractor.is_ready(stream):
            continue
        vector = np.asarray(extractor.compute(stream), dtype='<f4')
        norm = np.linalg.norm(vector)
        if not np.isfinite(norm) or norm <= 0:
            continue
        vector /= norm
        scores = sorted(((float(vector @ ref), i) for i, ref in enumerate(references)), reverse=True)
        if scores and scores[0][0] >= 0.55:
            if scores[0][1] in used or (len(scores) > 1 and scores[0][0] - scores[1][0] < 0.08):
                continue
            index = scores[0][1]
        elif len(references) < 16:
            index = len(references)
            references.append(vector)
        else:
            continue
        labels[label] = f'Speaker {index + 1}'
        used.add(index)
    return labels, base64.b64encode(b''.join(ref.tobytes() for ref in references)).decode('ascii')


def _observe(audio, state):
    import numpy as np
    with wave.open(io.BytesIO(audio), 'rb') as stream:
        pcm = stream.readframes(stream.getnframes())
    samples = np.frombuffer(pcm, '<i2').astype(np.float32) / 32768
    if len(samples) < 16000 or not samples.any():
        return [], [], state
    with _inference:
        detector, extractor, aligner = _models(os.environ['MEETING_TURN_MODELS'])
        rows = detector.process(samples).sort_by_start_time()
        names, updated = _speaker_numbers(extractor, samples, rows, state)
        intervals = [(r.start, r.end, names.get(r.speaker)) for r in rows]
        anchors = _word_anchors(aligner, samples)
    return anchors, intervals, updated


def _word_anchors(aligner, samples):
    # This local pass supplies timing only. It cannot rewrite the transcript.
    anchors = []
    for offset in range(0, len(samples), 20 * 16000):
        part = samples[offset:offset + 20 * 16000]
        if len(part) < 1600 or not part.any():
            continue
        stream = aligner.create_stream()
        stream.accept_waveform(16000, part)
        aligner.decode_stream(stream)
        result = stream.result
        words = []
        for token, stamp in zip(result.tokens, result.timestamps):
            if not words or token.startswith(' '):
                words.append([token, offset / 16000 + stamp])
            else:
                words[-1][0] += token
        anchors.extend((_key(word), stamp) for word, stamp in words if _key(word))
    return anchors


def audio_word_starts(wav, text, duration):
    """Time a cloud speech chunk without running a second speaker classifier."""
    import numpy as np
    with wave.open(io.BytesIO(wav), 'rb') as stream:
        pcm = stream.readframes(stream.getnframes())
    samples = np.frombuffer(pcm, '<i2').astype(np.float32) / 32768
    with _inference:
        aligner = _models(os.environ['MEETING_TURN_MODELS'])[2]
        anchors = _word_anchors(aligner, samples[:int(16000 * duration)])
    positions, known = _locations([_key(w) for w in text.split()], anchors, duration)
    return positions if known else []


def _locations(words, anchors, duration):
    # Anchor unique phrases; interpolate missing words only between observed times.
    known = {}
    if anchors and len(words) <= 3000:
        for i, j, length in SequenceMatcher(None, words, [a[0] for a in anchors]).get_matching_blocks():
            if length >= 2 or len(words) == 1:
                for pos in range(length):
                    known[i + pos] = min(anchors[j + pos][1], duration)
    positions = []
    left, start = 0, 0.
    for right, end in [*known.items(), (len(words), duration)]:
        end = max(start, end)
        positions.extend(start + (end-start)*(k-left)/(right-left) for k in range(left, right))
        left, start = right, end
    return positions, known


def _matches(a, b):
    # Limit work on untrusted, unusually long or repetitive transcripts.
    if not a or not b or len(a) > 3000 or len(b) > 4000:
        return []
    return SequenceMatcher(None, a, b).get_matching_blocks()


def _caption_labels(keys, times, known, turns):
    tokens, indices = [], []
    for i, turn in enumerate(turns):
        for word in turn['text'].split():
            tokens.append(_key(word))
            indices.append(i)
    if not tokens or len(tokens) > 4000:
        return [None] * len(keys), {}
    # A repeated run can occur in several speakers' captions. Do not guess.
    def triples(seq):
        return Counter(zip(seq, seq[1:], seq[2:]))
    left, right = triples(keys), triples(tokens)
    labels = [None] * len(keys)
    alternatives = {}
    blocked = {i for i, row in enumerate(turns)
               if any(other['start'] < row['end'] and other['end'] > row['start']
                      and other['speaker_name'] != row['speaker_name'] for other in turns)}
    for a, b, n in _matches(keys, tokens):
        for pos in range(n - 2):
            idx = indices[b + pos]
            triple = tuple(keys[a+pos:a+pos+3])
            if (idx in blocked or idx != indices[b+pos+2] or left[triple] != 1
                    or right[triple] != 1 or not all(triple)):
                continue
            row = turns[idx]
            if known and not (row['start'] - 5 <= times[a+pos] and times[a+pos+2] <= row['end'] + 5):
                continue
            labels[a+pos:a+pos+3] = [idx] * 3
    # Flag a disagreement only inside a turn with matching context on both sides.
    for a in range(1, len(labels) - 1):
        if labels[a] is not None or labels[a-1] is None:
            continue
        right = next((v for v in labels[a+1:a+5] if v is not None), None)
        if right == labels[a-1]:
            alternatives[a] = turns[right]['text']
    return labels, alternatives


def safe_captions(value, duration):
    if not isinstance(value, list) or len(value) > 1000:
        raise ValueError('Invalid captions')
    turns = []
    for row in value:
        if not isinstance(row, dict):
            raise ValueError('Invalid caption')
        start, end, name, text = (row.get(k) for k in ('start', 'end', 'speaker_name', 'text'))
        if not (_valid_time(start, duration + 0.01) and _valid_time(end, duration + 0.01)
                and start < end and _valid_display_field(name, 120) and isinstance(text, str)
                and 0 < len(text) <= 4000 and not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]', text)):
            continue
        if name.casefold() in GENERIC_NAMES or re.fullmatch(r'(speaker|guest|participant)\s*\d+', name, re.I):
            continue
        turns.append(dict(start=start, end=end, speaker_name=name, text=text))
    return turns


def timed_transcript(audio, text, duration, captions=(), state=''):
    words = text.split()
    if not words or len(words) > 5000:
        return [], state
    anchors, intervals = [], []
    if os.getenv('MEETING_TURN_MODELS') and duration <= 300:
        try:
            anchors, intervals, state = _observe(audio, state)
        except Exception:
            # Never lose valid ASR if the optional offline recognizer fails.
            logger.warning('Local turn analysis unavailable')
    keys = [_key(word) for word in words]
    times, known = _locations(keys, anchors, duration)
    labels, alternatives = _caption_labels(keys, times, known, captions)
    # Brand names and uncommon words often have no exact match in the
    # timing model. Keep an estimated word inside one continuous voice
    # interval only when nearby timed speech supports the same group.
    voices = []
    for i, stamp in enumerate(times):
        tolerance = 0.08 if i in known else 0
        matches = [(a, b, label) for a, b, label in intervals if a - tolerance <= stamp <= b + tolerance]
        voices.append(matches[0] if len(matches) == 1 and matches[0][2] else None)
    parts = []
    # Reserve a boundary for every remaining word, including unmatched text
    # after a late caption. Never absorb it into the preceding speaker's turn.
    epsilon = min(0.001, duration / (2 * len(words)))
    counts = Counter(labels)
    seen = Counter()
    for i, word in enumerate(words):
        start = times[i]
        name, source = None, None
        if labels[i] is not None:
            turn = captions[labels[i]]
            name, source = turn['speaker_name'], 'browser_caption'
            if not known:
                start = turn['start'] + (turn['end']-turn['start']) * seen[labels[i]] / counts[labels[i]]
                seen[labels[i]] += 1
        elif voices[i]:
            for j in range(max(0, i-6), min(len(words), i+7)):
                if j not in known or abs(times[j] - start) > 1.6 or voices[j] != voices[i]:
                    continue
                if all(voices[k] == voices[i] and labels[k] is None
                       for k in range(min(i, j), max(i, j) + 1)):
                    name, source = voices[i][2], 'audio'
                    break
        if not known and i and labels[i - 1] is not None and labels[i - 1] != labels[i]:
            start = max(start, captions[labels[i - 1]]['end'])
        start = min(start, duration - (len(words) - i) * epsilon)
        if parts:
            start = max(start, parts[-1]['start'] + epsilon)
        split = (not parts or parts[-1].get('speaker_label') != name
                 or parts[-1].get('label_source') != source
                 or start - parts[-1]['start'] >= 18
                 or (start - parts[-1]['start'] >= 6 and re.search(r'[.!?]$', words[i-1]))
                 or (i and times[i] - times[i-1] > 1.5))
        if split and (not parts or start > parts[-1]['start']) and start < duration:
            if parts:
                parts[-1]['end'] = start
            part = dict(start=start, end=duration, text=word)
            if name:
                part.update(speaker_label=name, label_source=source)
            parts.append(part)
        elif parts:
            parts[-1]['text'] += ' ' + word
        else:
            return [], state
        if i in alternatives:
            parts[-1]['caption_alternative'] = alternatives[i]
    return parts, state


def flag_differences(document, original, captions):
    """Show bounded comparison excerpts to the owner; never silently correct a quote."""
    if not captions or not captions['turns']:
        return
    # The existing pipeline can choose a fuller native caption transcript.
    # Compare that transcript to ASR, otherwise compare ASR against the captions.
    rows = document['segments']
    other = original if document['text'] != '\n'.join(r['text'] for r in original) else captions['turns']
    # Index by time so a repeated sentence later in the meeting is not evidence.
    buckets = {}
    for row in other:
        for idx in range(int(row['start']//300), int(row['end']//300)+1):
            buckets.setdefault(idx, []).append(row)
    for idx, candidates in buckets.items():
        left = [r for r in rows if int(r['start']//300) == idx]
        positions = [(r, _key(word)) for r in left for word in r['text'].split()]
        right = [w for r in candidates for w in r['text'].split()]
        matches = _matches([key for _, key in positions], [_key(w) for w in right])
        for (a, b, n), (x, y, size) in zip(matches, matches[1:]):
            if n >= 2 and size >= 2 and 0 < x-a-n <= 4 and 0 < y-b-n <= 4:
                row = positions[a+n][0]
                row.setdefault('caption_alternative', ' '.join(right[max(b, b+n-4):y+min(size, 4)])[:400])


# Keep audio features out of logs, durable storage, and client-readable fields.
# A multi-instance service can mount one dedicated Fernet key across instances.
@lru_cache(maxsize=1)
def _cipher():
    from cryptography.fernet import Fernet
    return Fernet(os.environ.get('MEETING_TURN_SESSION_KEY') or Fernet.generate_key())


def seal_state(uid, session, vectors):
    import json
    if not uid or not session or not vectors:
        return ''
    return _cipher().encrypt(json.dumps([uid, session, vectors]).encode()).decode('ascii')


def open_state(uid, session, token):
    import json
    from cryptography.fernet import InvalidToken
    if not token or not uid or not session:
        return ''
    try:
        user, recording, vectors = json.loads(_cipher().decrypt(token.encode(), ttl=1800))
        return vectors if (uid, session) == (user, recording) else ''
    except (InvalidToken, ValueError):
        return ''
