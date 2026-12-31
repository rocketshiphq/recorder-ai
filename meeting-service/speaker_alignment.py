"""Attribute ASR words only where platform captions provide unambiguous evidence."""

from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from itertools import groupby
import math
import re
import unicodedata
import uuid


SOURCES = {'meet': 'google_meet_caption', 'teams': 'teams_caption'}
CAPTION_TOLERANCE = 30
MAX_TRANSCRIPT_CHARS = 200_000
MAX_SEGMENTS = 5_000
ANCHOR_WORDS = 3
WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
GENERIC_NAMES = {'you', 'me', 'self', 'unknown', 'unknown speaker', 'speaker unknown',
                 'unidentified speaker', 'unidentified', 'anonymous', 'participant', 'speaker',
                 'unknown participant', 'guest'}


def _valid_display_field(value, limit):
    return (isinstance(value, str) and 1 <= len(value) <= limit and value == value.strip()
            and not any(char in '<>' or unicodedata.category(char).startswith('C')
                        or unicodedata.category(char) in {'Zl', 'Zp'} for char in value))


def _valid_time(value, limit):
    if type(value) not in (int, float) or not 0 <= value <= limit:
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def validate_caption_artifact(value, execution_id, provider, duration):
    """Verify the sidecar against the execution and project only supported fields."""
    try:
        uuid.UUID(execution_id)
    except (TypeError, ValueError, AttributeError) as error:
        raise ValueError('Invalid caption execution ID') from error
    if (not isinstance(value, dict) or type(value.get('schema_version')) is not int
            or value['schema_version'] != 1 or value.get('execution_id') != execution_id
            or not isinstance(provider, str) or provider not in SOURCES or value.get('provider') != provider
            or not _valid_time(duration, float('inf'))):
        raise ValueError('Invalid caption artifact metadata')

    status, turns = value.get('status'), value.get('turns')
    if (status not in ('captured', 'partial', 'unavailable') or not isinstance(turns, list)
            or len(turns) > 10_000 or (status == 'unavailable' and turns)):
        raise ValueError('Invalid caption artifact status or turns')

    safe_turns = []
    previous_start = text_length = 0
    time_limit = duration + CAPTION_TOLERANCE
    for turn in turns:
        if not isinstance(turn, dict) or turn.get('source') != SOURCES[provider]:
            raise ValueError('Invalid caption turn source')
        start, end, caption = turn.get('start'), turn.get('end'), turn.get('text')
        if (not _valid_time(start, time_limit) or not _valid_time(end, time_limit)
                or start < previous_start or start > end):
            raise ValueError('Invalid caption timestamps')
        if not isinstance(caption, str) or not caption.strip():
            raise ValueError('Invalid caption text')
        text_length += len(caption)
        if text_length > 250_000:
            raise ValueError('Caption text exceeds limit')
        name = turn.get('speaker_name')
        if not _valid_display_field(name, 120):
            raise ValueError('Invalid caption speaker name')
        generic_name = ' '.join(_word_key(word.group()) for word in WORD.finditer(name))
        if (not generic_name or generic_name in GENERIC_NAMES
                or re.fullmatch(r'(?:speaker|participant|guest|unknown)(?: \d+)+', generic_name)):
            raise ValueError('Unidentified caption speaker')

        safe_turn = {'start': start, 'end': end, 'text': caption, 'speaker_name': name,
                     'source': SOURCES[provider]}
        if 'speaker_id' in turn:
            if not _valid_display_field(turn['speaker_id'], 200):
                raise ValueError('Invalid caption speaker ID')
            safe_turn['speaker_id'] = turn['speaker_id']
        starts = turn.get('word_starts')
        if (isinstance(starts, list) and len(starts) == len(caption.split())
                and all(_valid_time(t, end) and t >= start for t in starts)
                and all(a <= b for a,b in zip(starts,starts[1:]))):
            safe_turn['word_starts'] = starts
        safe_turns.append(safe_turn)
        previous_start = start

    return {'schema_version': 1, 'execution_id': execution_id, 'provider': provider,
            'status': status, 'turns': safe_turns}


def _word_key(word):
    return unicodedata.normalize('NFKC', word).casefold().replace('’', "'")


def roster_name_key(name):
    # Normalize spelling presentation, without matching initials, nicknames,
    # first names alone or email local-parts.
    if not _valid_display_field(name, 120) or '@' in name:
        return None
    words = tuple(WORD.findall(_word_key(name)))
    normalized = ' '.join(words)
    if (len(words) < 2 or normalized in GENERIC_NAMES
            or re.fullmatch(r'(?:speaker|participant|guest|unknown)(?: \d+)+', normalized)):
        return None
    return words


def roster_display_matches(segments, attendee_context):
    """Find unique calendar display-name matches for independently attributed Meet turns.

    This is a spelling hint. The captured label remains the speaker name and
    neither the calendar name nor the label establishes an email identity.
    """
    names = defaultdict(list)
    for person in attendee_context:
        name = person.get('name_hint')
        key = roster_name_key(name)
        if key is not None:
            names[key].append(name)

    speaker_ids = defaultdict(set)
    for segment in segments:
        if (segment.get('speaker_source') != SOURCES['meet']
                or segment.get('speaker_match') != 'caption_text_match'):
            continue
        key = roster_name_key(segment.get('speaker_name'))
        if key not in names:
            continue
        ids = speaker_ids[key]
        if segment.get('speaker_id'):
            ids.add(segment['speaker_id'])

    return {key: names[key][0] for key, ids in speaker_ids.items()
            if len(names[key]) == 1 and len(ids) <= 1}


def reconcile_roster_display_names(segments, attendee_context):
    matches = roster_display_matches(segments, attendee_context)
    reconciled = []
    for segment in segments:
        if 'speaker_roster_name' in segment:
            segment = {key: value for key, value in segment.items() if key != 'speaker_roster_name'}
        key = roster_name_key(segment.get('speaker_name'))
        if (segment.get('speaker_source') == SOURCES['meet']
                and segment.get('speaker_match') == 'caption_text_match' and key in matches):
            segment = {**segment, 'speaker_roster_name': matches[key]}
        reconciled.append(segment)
    return reconciled


def _identity(turn):
    return turn['speaker_name'], turn.get('speaker_id')


def _overlapping_turns(turns):
    # Intervals starting before this turn ends, less intervals already ended at
    # its start, gives the overlap count. Compare the total and same-speaker counts.
    positive = [(index, turn) for index, turn in enumerate(turns) if turn['start'] < turn['end']]
    starts = [turn['start'] for _, turn in positive]
    ends = sorted(turn['end'] for _, turn in positive)
    by_identity = defaultdict(lambda: ([], []))
    for _, turn in positive:
        own_starts, own_ends = by_identity[_identity(turn)]
        own_starts.append(turn['start'])
        own_ends.append(turn['end'])
    for _, own_ends in by_identity.values():
        own_ends.sort()

    points = [(index, turn) for index, turn in enumerate(turns) if turn['start'] == turn['end']]
    point_times = [turn['start'] for _, turn in points]
    own_points = defaultdict(list)
    for _, turn in points:
        own_points[_identity(turn)].append(turn['start'])

    conflicts = set()
    for index, turn in positive:
        start, end = turn['start'], turn['end']
        own_starts, own_ends = by_identity[_identity(turn)]
        if bisect_left(starts, end) - bisect_right(ends, start) > (
                bisect_left(own_starts, end) - bisect_right(own_ends, start)):
            conflicts.add(index)
        same_points = own_points[_identity(turn)]
        if bisect_right(point_times, end) - bisect_left(point_times, start) > (
                bisect_right(same_points, end) - bisect_left(same_points, start)):
            conflicts.add(index)
    for index, turn in points:
        point = turn['start']
        own_starts, own_ends = by_identity[_identity(turn)]
        same_points = own_points[_identity(turn)]
        # A single native observation has no duration. Include its boundaries
        # and coincident points rather than claiming simultaneous speakers.
        if (bisect_right(starts, point) - bisect_left(ends, point) >
                bisect_right(own_starts, point) - bisect_left(own_ends, point)
                or bisect_right(point_times, point) - bisect_left(point_times, point) >
                bisect_right(same_points, point) - bisect_left(same_points, point)):
            conflicts.add(index)
    return conflicts


def _overlapping_words(turns, words):
    """A late correction to one word must not invalidate a whole long caption.

    Use observed word intervals only when the tokens line up exactly. Otherwise
    a conflict blocks the whole row, as it does for untimed captions.
    """
    intervals = []
    for index in _overlapping_turns(turns):
        turn = turns[index]
        starts = turn.get('word_starts')
        if not starts or len(starts) != len(turn['text'].split()):
            intervals.append((turn, index, None))
            continue
        # Caption timestamps are per whitespace token. Hyphenated names and
        # URLs can contain several searchable words in that same interval.
        # The row's end can be a punctuation revision long after its last
        # observed word. Do not extend the final word over later speakers.
        offset = 0
        for token, start, end in zip(turn['text'].split(), starts, starts[1:] + [starts[-1]]):
            # A delayed caption revision can arrive many seconds after its
            # preceding word. Treat that word as a point observation rather
            # than projecting it across an intervening speaker's entire turn.
            if end - start > 3:
                end = start
            for _ in WORD.finditer(token):
                intervals.append(({**turn, 'start': start, 'end': end}, index, offset))
                offset += 1
    intervals.sort(key=lambda row: row[0]['start'])
    blocked = set()
    for i in _overlapping_turns([row[0] for row in intervals]):
        _, index, offset = intervals[i]
        if offset is None:
            blocked.update((index, pos) for pos in range(len(words[index])))
        else:
            blocked.add((index, offset))
    return blocked


def _index_anchors(groups):
    """Index every point in each token sequence once, discarding repeated anchors."""
    anchors = {}
    for group, words in enumerate(groups):
        keys = [_word_key(word.group()) for word in words]
        for start in range(len(keys) - ANCHOR_WORDS + 1):
            key = tuple(keys[start:start + ANCHOR_WORDS])
            anchors[key] = None if key in anchors else (group, start)
    return anchors


def _discard_reordered_matches(matches, conflict):
    """Keep only correspondences shared by every longest ordered alignment.

    A single stale caption can cross hundreds of good matches. Reject that
    outlier without picking either side of an equally plausible swap.
    """
    cells = [(row, index, pos) for row in matches for index, pos in enumerate(row)
             if pos is not None and pos != conflict]
    if not cells:
        return

    def ranks(positions):
        # Length of the longest increasing subsequence ending at each word.
        tails = []
        for pos in positions:
            rank = bisect_left(tails, pos)
            if rank == len(tails):
                tails.append(pos)
            else:
                tails[rank] = pos
            yield rank + 1

    forward = list(ranks(pos for _, _, pos in cells))
    backward = list(ranks((-t, -w) for _, _, (t, w) in reversed(cells)))[::-1]
    longest = max(forward)
    options = Counter(a for a, b in zip(forward, backward) if a + b - 1 == longest)
    for (row, index, _), a, b in zip(cells, forward, backward):
        if a + b - 1 != longest or options[a] != 1:
            row[index] = conflict


def _extend_phrases(words, labels, matches, captions, overlaps):
    """Recover repeated words only as exact continuations of a unique anchor.

    Never cross a caption boundary, a disputed word or a disagreement between
    the left and right anchors. An unmatched interruption stays anonymous.
    """
    proposed = [None] * len(words)
    for step in (1, -1):
        cursor = None
        for index in (range(len(words)) if step == 1 else reversed(range(len(words)))):
            if labels[index] is not None:
                cursor = matches[index]
                continue
            if cursor is None:
                continue
            turn, pos = cursor
            pos += step
            cursor = None
            if (matches[index] is not None or not 0 <= pos < len(captions[turn])
                    or (turn, pos) in overlaps
                    or _word_key(words[index].group()) != _word_key(captions[turn][pos].group())):
                continue
            cursor = (turn, pos)
            proposed[index] = cursor if proposed[index] in (None, cursor) else False
    for index, position in enumerate(proposed):
        if position:
            labels[index] = position[0]


def _keep_words_whole(text, words, labels):
    # Regex tokens may divide a single word, e.g. a URL or a hyphenated name.
    # Do not split that word across speakers or label just one of its pieces.
    first = 0
    for end in range(1, len(words) + 1):
        if end < len(words) and not re.search(r'\s', text[words[end-1].end():words[end].start()]):
            continue
        if end - first > 1 and len(set(labels[first:end])) > 1:
            labels[first:end] = [None] * (end - first)
        first = end


def _split_segment(segment, words, labels, turns):
    start, end, text = segment['start'], segment['end'], segment['text']
    last_word = last_char = 0
    last_time = start
    for label, group in groupby(labels):
        count = sum(1 for _ in group)
        next_word = last_word + count
        next_char = words[next_word].start() if next_word < len(words) else len(text)
        if next_word < len(words):
            while next_char and not text[next_char - 1].isspace():
                next_char -= 1
        next_time = end if next_word == len(words) else start + (end - start) * next_word / len(words)
        part = {**segment, 'start': last_time, 'end': next_time, 'text': text[last_char:next_char]}
        if label is not None:
            caption = turns[label]
            part.update(speaker_name=caption['speaker_name'], speaker_source=caption['source'],
                        speaker_match='caption_text_match')
            if 'speaker_id' in caption:
                part['speaker_id'] = caption['speaker_id']
        yield part
        last_word, last_char, last_time = next_word, next_char, next_time


CAPTION_LED_MIN_WORDS = 40
CAPTION_TURN_GAP = 20
CAPTION_PART_CHARS = 4_000


CAPTION_REPEAT_WINDOW = 600
CAPTION_OVERLAP_WORDS = 6


def _words(text):
    return [word.casefold() for word in WORD.findall(text)]


def _contains(longer, shorter):
    if len(shorter) > len(longer):
        return False
    return any(longer[index:index + len(shorter)] == shorter for index in range(len(longer) - len(shorter) + 1))


CAPTION_REPEAT_WORDS = 10


def _without_repeats(turn, words, said):
    """Remove every stretch of the row covered by a CAPTION_REPEAT_WORDS window already said."""
    if len(words) < CAPTION_REPEAT_WORDS or not said:
        return turn, words
    covered = [False] * len(words)
    for i in range(len(words) - CAPTION_REPEAT_WORDS + 1):
        if tuple(words[i:i + CAPTION_REPEAT_WORDS]) in said:
            covered[i:i + CAPTION_REPEAT_WORDS] = [True] * CAPTION_REPEAT_WORDS
    if not any(covered):
        return turn, words
    matches = list(WORD.finditer(turn['text']))
    pieces, index = [], 0
    while index < len(words):
        if covered[index]:
            index += 1
            continue
        end = index
        while end < len(words) and not covered[end]:
            end += 1
        start_char = matches[index].start() if index else 0
        end_char = matches[end].start() if end < len(words) else len(turn['text'])
        pieces.append(turn['text'][start_char:end_char].strip())
        index = end
    text = ' '.join(piece for piece in pieces if piece)
    trimmed = {**turn, 'text': text}
    starts = trimmed.pop('word_starts', [])
    if len(starts) == len(words) and all(len(WORD.findall(token)) == 1 for token in turn['text'].split()):
        trimmed['word_starts'] = [stamp for stamp, gone in zip(starts, covered) if not gone]
    return trimmed, [word for word, gone in zip(words, covered) if not gone]


def _unique_caption_rows(turns):
    """Meet keeps re-showing a caption line while it grows and after it scrolls, so the
    same words arrive several times. Keep each passage once, in its fullest form."""
    kept, heard = [], []
    for turn in sorted(turns, key=lambda turn: (turn['start'], turn['end'])):
        words = _words(turn['text'])
        if not words:
            continue
        # Compare with every row as originally shown, not as trimmed, so a later
        # copy of a row that was itself trimmed is still recognised.
        recent = [(start, raw) for start, speaker, raw in heard
                  if speaker == _identity(turn) and turn['start'] - start <= CAPTION_REPEAT_WINDOW]
        heard.append((turn['start'], _identity(turn), words))
        if any(_contains(raw, words) for _, raw in recent):
            continue
        duplicate = False
        for earlier in reversed(kept):
            if turn['start'] - earlier['row']['start'] > CAPTION_REPEAT_WINDOW:
                break
            if _identity(earlier['row']) != _identity(turn):
                continue
            if _contains(earlier['words'], words):
                # Already said: a repeat or an earlier, shorter view of the same line.
                # A late re-display says nothing about when the words were spoken.
                duplicate = True
                break
            if _contains(words, earlier['words']) or words[:CAPTION_OVERLAP_WORDS * 2] == earlier['words'][:CAPTION_OVERLAP_WORDS * 2]:
                # The same line, grown longer: keep the fuller text where it first appeared.
                grew_live = turn['start'] - earlier['row']['end'] <= CAPTION_TURN_GAP
                prior = earlier['row']
                earlier['row'] = {**prior, 'text': turn['text'],
                                  'end': max(prior['end'], turn['end']) if grew_live else prior['end']}
                earlier['row'].pop('word_starts', None)
                if grew_live and turn.get('word_starts'):
                    # Replayed prefixes carry the time they reappeared. Keep
                    # their earlier observation when Meet appends a new tail.
                    stamps = list(turn['word_starts'])
                    for i, (old, new, stamp) in enumerate(zip(prior['text'].split(), turn['text'].split(),
                                                              prior.get('word_starts', []))):
                        if _words(old) != _words(new):
                            break
                        stamps[i] = min(stamp, stamps[i])
                    earlier['row']['word_starts'] = stamps
                earlier['words'] = words
                duplicate = True
                break
        if duplicate:
            continue
        # Meet also re-shows parts of a long line inside later rows. Drop any run of
        # CAPTION_REPEAT_WORDS or more words this speaker already said recently.
        said = {tuple(raw[i:i + CAPTION_REPEAT_WORDS]) for _, raw in recent for i in range(len(raw) - CAPTION_REPEAT_WORDS + 1)}
        turn, words = _without_repeats(turn, words, said)
        if not words:
            continue
        kept.append({'row': turn, 'words': words})
    return [entry['row'] for entry in kept]


def _caption_led_parts(turns, *, deduplicated=False):
    """One part per run of caption rows from the same speaker, in spoken order.

    The platform shows a display name on every caption row, so each part carries
    the name the meeting itself showed for those words. Nothing is inferred.
    """
    parts = []
    for turn in (turns if deduplicated else _unique_caption_rows(turns)):
        text = ' '.join(turn['text'].split())
        if not text:
            continue
        starts = turn.get('word_starts', [])
        if len(starts) != len(text.split()):
            starts = []
        last = parts[-1] if parts else None
        if (last and last['speaker_name'] == turn['speaker_name'] and last.get('speaker_id') == turn.get('speaker_id')
                and turn['start'] - last['end'] <= CAPTION_TURN_GAP
                and len(last['text']) + len(text) < CAPTION_PART_CHARS):
            if starts and last.get('word_starts'):
                last['word_starts'].extend(max(t, last['end']) for t in starts)
            else:
                last.pop('word_starts', None)
            last['text'] += ' ' + text
            last['end'] = max(last['end'], turn['end'])
            continue
        # Caption rows keep being revised after the next speaker starts, so a
        # row's end can pass the next start. Parts must not overlap.
        if last and turn['end'] <= last['end'] and last['start'] < turn['start']:
            # A late revision to the previous speaker must not erase the entire
            # next turn. Use the observed handoff and interpolate stale cues.
            last['end'] = turn['start']
            if last.get('word_starts') and last['word_starts'][-1] >= last['end']:
                last.pop('word_starts')
        start = max(turn['start'], last['end']) if last else turn['start']
        part = {'start': start, 'end': max(start, turn['end']), 'text': text,
                'speaker_name': turn['speaker_name'], 'speaker_source': turn['source'],
                'speaker_match': 'caption_text_match'}
        if starts:
            part['word_starts'] = [max(t, start) for t in starts]
        if 'speaker_id' in turn:
            part['speaker_id'] = turn['speaker_id']
        parts.append(part)
    return parts


def _caption_led(result, caption_artifact, turns):
    """Keep native timing when captions agree, or recover a tiny ASR fragment.

    A word count cannot establish coverage. Even a longer caption feed can
    omit a whole speaker or replace a negation with unrelated words.
    """
    if any(len(turn['text']) > CAPTION_PART_CHARS for turn in caption_artifact['turns']):
        return None
    parts = _caption_led_parts(turns, deduplicated=True)
    text = '\n'.join(part['text'] for part in parts)
    if not parts or len(parts) > MAX_SEGMENTS or len(text) > MAX_TRANSCRIPT_CHARS:
        return None
    caption_words = _words(text)
    if len(caption_words) < CAPTION_LED_MIN_WORDS:
        return None
    spoken = _words(result['text'])
    # Recover a single short fragment only when the platform captured
    # substantially more. Otherwise keep every ASR word in its original order.
    fragment = (len(result['segments']) == 1 and len(spoken) < CAPTION_LED_MIN_WORDS
                and len(caption_words) >= 4 * len(spoken))
    if not fragment and spoken != caption_words:
        return None
    timing = [part.pop('word_starts', []) for part in parts]
    if any(timing):
        result = {**result, 'word_starts': timing}
    return {**result, 'segments': parts, 'text': text, 'speaker_coverage': 1.0,
            'speaker_attribution': 'platform_captions' if caption_artifact['status'] == 'captured' else 'partial'}


def align_speakers(segments, caption_artifact):
    """Attribute the transcript from platform captions.

    Keep complete ASR chunks when captions disagree, splitting only at
    unambiguous caption matches.
    """
    result = {'schema_version': 2, 'model': 'OpenAI', 'speaker_attribution': 'unavailable',
              'speaker_timing': 'approximate', 'speaker_coverage': 0.0, 'segments': segments,
              'text': '\n'.join(segment['text'] for segment in segments)}
    if (not caption_artifact or caption_artifact['status'] == 'unavailable'
            or not caption_artifact['turns'] or len(result['text']) > MAX_TRANSCRIPT_CHARS):
        return result
    turns = _unique_caption_rows(caption_artifact['turns'])
    led = _caption_led(result, caption_artifact, turns)
    if led:
        return led

    caption_words = [list(WORD.finditer(turn['text'])) for turn in turns]
    overlaps = _overlapping_words(turns, caption_words)
    asr_words = [list(WORD.finditer(segment['text'])) for segment in segments]
    asr_anchors = _index_anchors(asr_words)
    caption_anchors = _index_anchors(caption_words)
    matches = [[None] * len(words) for words in asr_words]
    conflict = (-1, -1)
    candidates = []
    for anchor, caption in caption_anchors.items():
        asr = asr_anchors.get(anchor)
        if asr is None or caption is None:
            continue
        group, start = asr
        turn_index, caption_start = caption
        if any((turn_index, caption_start + offset) in overlaps for offset in range(ANCHOR_WORDS)):
            continue
        segment, turn = segments[group], turns[turn_index]
        if (turn['end'] < segment['start'] - CAPTION_TOLERANCE
                or turn['start'] > segment['end'] + CAPTION_TOLERANCE):
            continue
        candidates.append((group, start, turn_index, caption_start))
        for offset in range(ANCHOR_WORDS):
            position = (turn_index, caption_start + offset)
            existing = matches[group][start + offset]
            matches[group][start + offset] = position if existing in (None, position) else conflict

    _discard_reordered_matches(matches, conflict)
    labels = [[None] * len(words) for words in asr_words]
    for group, start, turn_index, caption_start in candidates:
        if all(matches[group][start + offset] == (turn_index, caption_start + offset)
               for offset in range(ANCHOR_WORDS)):
            labels[group][start:start + ANCHOR_WORDS] = [turn_index] * ANCHOR_WORDS

    parts = []
    named = 0
    for segment, words, word_labels, positions in zip(segments, asr_words, labels, matches):
        _extend_phrases(words, word_labels, positions, caption_words, overlaps)
        _keep_words_whole(segment['text'], words, word_labels)
        attributed = sum(label is not None for label in word_labels)
        if attributed:
            parts.extend(_split_segment(segment, words, word_labels, turns))
            named += attributed
        else:
            parts.append(segment)
        if len(parts) > MAX_SEGMENTS:
            return result

    if named:
        coverage = named / sum(map(len, asr_words))
        result.update(segments=parts, speaker_coverage=coverage,
                      speaker_attribution='platform_captions' if coverage == 1 and caption_artifact['status'] == 'captured'
                      else 'partial')
    return result


def transcript_text(segments):
    """Render verified speaker names and approximate segment times when available."""
    first = segments[0] if segments else {}
    status, coverage = first.get('speaker_attribution'), first.get('speaker_coverage')
    if (status not in ('unavailable', 'partial', 'platform_captions')
            or type(coverage) not in (int, float) or not math.isfinite(coverage) or not 0 <= coverage <= 1):
        status = None
    label_speakers = bool(status or any(segment.get('speaker_name') for segment in segments))
    def line(segment):
        text = segment['text'].strip()
        start = segment.get('start')
        match = re.match(r'^\s*(\[\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\])\s*', text)
        timestamp = match.group(1) if match else ''
        if match:
            text = text[match.end():]
        elif type(start) in (int, float) and 0 <= start < 1_000_000_000 and math.isfinite(start):
            seconds = int(start)
            timestamp = f'[{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}]'
        if label_speakers:
            speaker = segment.get('speaker_name')
            if (speaker and segment.get('speaker_source') in ('google_meet_caption', 'teams_caption')
                    and segment.get('speaker_match') == 'caption_text_match'):
                speaker = segment.get('speaker_roster_name') or speaker
            label = speaker if status != 'unavailable' and speaker else 'Speaker unknown'
            if segment.get('speaker_source') == 'audio' and re.fullmatch(r'Speaker [1-9]\d?', speaker or ''):
                label = speaker
            text = f'{label}: {text}'
        return f'{timestamp} {text}' if timestamp else text

    body = '\n'.join(line(segment) for segment in segments)
    if not status:
        return body
    notice = ('Speaker identification unavailable for this recording.' if status == 'unavailable' else
              ('Speaker identification is partial.' if status == 'partial' else 'Speaker identification uses platform captions.')
              + ' Names are platform display labels. Timings are approximate.')
    return notice + '\n\n' + body
