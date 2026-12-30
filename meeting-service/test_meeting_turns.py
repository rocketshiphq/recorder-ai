import pytest

import meeting_turns as turns


@pytest.fixture(autouse=True)
def no_models(monkeypatch):
    monkeypatch.delenv('MEETING_TURN_MODELS', raising=False)


def test_ambiguous_or_invalid_names_do_not_become_speakers():
    text = 'Please send that report'
    data = [dict(start=0, end=1, speaker_name=name, text=text) for name in
            ('You', 'Speaker 1', '<text>', 'A\nB', 'Pat', 'Taylor')]
    captions = turns.safe_captions(data, 4)
    assert len(captions) == 2
    for start in (0, 2):
        captions[1].update(start=start, end=start+1)
        result, _ = turns.timed_transcript(b'', text, 4, captions)
        assert all('speaker_label' not in r for r in result)


def test_caption_splits_preserve_asr_and_mark_discrepancy():
    text = 'I will process stars for the meeting. Thank you very much.'
    captions = [dict(start=1, end=4, speaker_name='Pat', text='I will process tasks for the meeting.'),
                dict(start=5, end=7, speaker_name='Rin', text='Thank you very much.')]
    rows, _ = turns.timed_transcript(b'', text, 8, captions)
    assert ' '.join(r['text'] for r in rows) == text
    assert any('process tasks' in r.get('caption_alternative', '') for r in rows)
    assert rows[0]['speaker_label'] == 'Pat' and rows[-1]['speaker_label'] == 'Rin'
    assert rows[0]['start'] == 1 and rows[-1]['start'] == 5
    assert all('speaker_match' not in r and 'speaker_name' not in r for r in rows)


def test_audio_overlap_does_not_attribute_ambiguous_words(monkeypatch):
    monkeypatch.setenv('MEETING_TURN_MODELS', '/unused')
    text = 'one two three four five six'
    monkeypatch.setattr(turns, '_observe', lambda *_: (
        [(w, i) for i, w in enumerate(text.split())],
        [(0, 3, 'Speaker 1'), (2, 6, 'Speaker 2')], 'next'))
    rows, state = turns.timed_transcript(b'', text, 6)
    assert [r.get('speaker_label') for r in rows] == ['Speaker 1', None, 'Speaker 2']
    assert rows[1]['text'] == 'three four' and state == 'next'


def test_offline_failure_retains_words(monkeypatch):
    monkeypatch.setenv('MEETING_TURN_MODELS', '/missing')
    text = 'A sentence with some words. ' * 20
    rows, _ = turns.timed_transcript(b'', text, 180)
    assert ' '.join(row['text'] for row in rows) == text.strip()
    assert len(rows) > 1 and all(0 <= row['start'] < row['end'] <= 180 for row in rows)


def test_disagreement_on_both_caption_and_asr_led_transcripts():
    asr = [dict(start=0, end=10, text='I will process stars for the meeting.')]
    native = [dict(start=0, end=10, text='I will process tasks for the meeting.')]
    for chosen, expected in ((asr, 'tasks'), (native, 'stars')):
        doc = dict(text=chosen[0]['text'], segments=[dict(chosen[0])])
        turns.flag_differences(doc, asr, {'turns': native})
        assert expected in doc['segments'][0]['caption_alternative']
        assert doc['segments'][0]['text'] == doc['text']


def test_late_caption_does_not_claim_unmatched_trailing_words():
    text = 'We should ship tomorrow. Other unknown words here.'
    rows, _ = turns.timed_transcript(b'', text, 10, [
        dict(start=8, end=9, speaker_name='Pat', text='We should ship tomorrow.')])
    assert rows[0]['text'] == 'We should ship tomorrow.'
    assert rows[1]['text'] == 'Other unknown words here.' and 'speaker_label' not in rows[1]
    assert rows[0]['start'] < rows[1]['start'] < 10


def test_state_is_opaque_and_scoped_to_user_and_recording():
    token = turns.seal_state('user', 'room', 'transient-voice-features')
    assert 'transient' not in token
    assert turns.open_state('user', 'room', token) == 'transient-voice-features'
    assert turns.open_state('other', 'room', token) == ''
    assert turns.open_state('user', 'other', token) == ''
    assert turns.open_state('user', 'room', 'bad-value') == ''


def test_uncommon_words_inside_a_continuous_voice_do_not_fragment_the_turn(monkeypatch):
    monkeypatch.setenv('MEETING_TURN_MODELS', '/models')
    text = 'Please send Project Mezzanine the updated deck for review.'
    anchors = [('please', 0.1), ('send', 0.5), ('the', 1.9), ('updated', 2.2),
               ('deck', 2.5), ('for', 2.9), ('review', 3.2)]
    monkeypatch.setattr(turns, '_observe', lambda *_: (anchors, [(0, 4, 'Speaker 1')], 'state'))
    rows, _ = turns.timed_transcript(b'', text, 4)
    assert len(rows) == 1 and rows[0]['text'] == text and rows[0]['speaker_label'] == 'Speaker 1'


@pytest.mark.parametrize('intervals', [
    [(0, 0.75, 'Speaker 1'), (1.85, 4, 'Speaker 1')],
    [(0, 4, 'Speaker 1'), (0.8, 1.7, 'Speaker 2')],
])
def test_unmatched_words_in_a_gap_or_overlap_are_not_grouped(monkeypatch, intervals):
    monkeypatch.setenv('MEETING_TURN_MODELS', '/models')
    anchors = [('we', 0.1), ('heard', 0.5), ('after', 2), ('lunch', 2.4)]
    monkeypatch.setattr(turns, '_observe', lambda *_: (anchors, intervals, 'state'))
    rows, _ = turns.timed_transcript(b'', 'We heard something after lunch', 4)
    assert rows[1]['text'] == 'something' and 'speaker_label' not in rows[1]
