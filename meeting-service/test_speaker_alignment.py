import uuid

import pytest

from speaker_alignment import align_speakers, transcript_text, validate_caption_artifact


EXECUTION_ID = str(uuid.uuid4())


def caption(start, end, text, name, **fields):
    return {'start': start, 'end': end, 'text': text, 'speaker_name': name,
            'source': 'google_meet_caption', **fields}


def artifact(*turns, status='captured'):
    return {'schema_version': 1, 'execution_id': EXECUTION_ID, 'provider': 'meet',
            'status': status, 'turns': list(turns)}


def align(text, *turns, status='captured', duration=300):
    evidence = validate_caption_artifact(artifact(*turns, status=status), EXECUTION_ID, 'meet', duration)
    return align_speakers([{'start': 0, 'end': duration, 'text': text}], evidence)


def test_alternating_speakers_split_coarse_asr_and_preserve_exact_text():
    text = '  We’ll ship on Tuesday.\n\nThat works for me!  I can send the summary.\n'
    result = align(text, caption(1, 4, "we'll ship on tuesday", 'Ava', speaker_id='platform-id'),
                   caption(4, 7, 'that works for me', 'Ben'),
                   caption(7, 8, 'I can send the summary', 'Ava', speaker_id='platform-id'))
    parts = result['segments']
    assert [part['speaker_name'] for part in parts] == ['Ava', 'Ben', 'Ava']
    assert [part.get('speaker_id') for part in parts] == ['platform-id', None, 'platform-id']
    assert {part['speaker_source'] for part in parts} == {'google_meet_caption'}
    assert {part['speaker_match'] for part in parts} == {'caption_text_match'}
    assert result['speaker_timing'] == 'approximate'
    assert result['speaker_attribution'] == 'platform_captions'
    assert result['speaker_coverage'] == 1.0
    assert result['schema_version'] == 2
    assert result['text'] == text == ''.join(part['text'] for part in parts)
    assert parts[0]['start'] == 0 and parts[-1]['end'] == 300
    assert parts[0]['end'] == parts[1]['start'] < parts[1]['end'] == parts[2]['start']
    assert transcript_text(parts) == ('[00:00:00] Ava: We’ll ship on Tuesday.\n'
                                      '[00:01:32] Ben: That works for me!\n'
                                      '[00:03:04] Ava: I can send the summary.')


def test_repeated_phrase_does_not_inherit_a_speaker_in_either_transcript():
    text = 'Could you repeat that? Could you repeat that? The delivery is confirmed.'
    repeated_asr = align(text, caption(1, 3, 'Could you repeat that', 'Ava'),
                         caption(8, 9, 'The delivery is confirmed', 'Ben'))
    assert [part.get('speaker_name') for part in repeated_asr['segments']] == [None, 'Ben']
    repeated_caption = align('Could you repeat that?', caption(1, 3, 'Could you repeat that', 'Ava'),
                             caption(8, 9, 'Could you repeat that', 'Ben'))
    assert repeated_caption['speaker_attribution'] == 'unavailable'


def test_cross_speaker_overlap_withholds_attribution_even_for_unique_phrases():
    text = 'Schedule the next meeting. Choose the earlier date. Share the calendar invitation.'
    result = align(text, caption(1, 9, 'Schedule the next meeting', 'Ava'),
                   caption(3, 7, 'Choose the earlier date', 'Ben'),
                   caption(9, 13, 'Share the calendar invitation', 'Ava'))
    assert [part.get('speaker_name') for part in result['segments']] == [None, 'Ava']
    assert result['speaker_coverage'] == pytest.approx(1 / 3)


def test_conflicting_word_and_reordered_anchors_do_not_label_fragments():
    conflict = align('Alpha beta gamma delta epsilon.', caption(1, 2, 'Alpha beta gamma', 'Ava'),
                     caption(2, 3, 'Gamma delta epsilon', 'Ben'))
    reordered = align('The revised budget passed. We will check again.',
                      caption(1, 2, 'We will check again', 'Ava'),
                      caption(2, 3, 'The revised budget passed', 'Ben'))
    assert conflict['speaker_attribution'] == reordered['speaker_attribution'] == 'unavailable'


def test_mismatch_stays_unknown_and_preserves_spaces_and_punctuation():
    text = 'Open the report,  tomorow.\tClose the tab. '
    result = align(text, caption(1, 8, 'Open the report tomorrow. Close the tab.', 'Ava'))
    assert [part.get('speaker_name') for part in result['segments']] == ['Ava', None, 'Ava']
    assert result['segments'][1]['text'] == 'tomorow.\t'
    assert ''.join(part['text'] for part in result['segments']) == text
    assert transcript_text(result['segments']) == ('[00:00:00] Ava: Open the report,\n'
                                                   '[00:02:08] Speaker unknown: tomorow.\n'
                                                   '[00:02:51] Ava: Close the tab.')
    assert result['speaker_attribution'] == 'partial'
    assert result['speaker_coverage'] == pytest.approx(6 / 7)


@pytest.mark.parametrize('first, second', [( (1, 5), (3, 3)), ((3, 3), (3, 3)),
                                          ((1, 3), (3, 3)), ((3, 3), (3, 6))])
def test_conflicting_point_captions_withhold_both_speakers(first, second):
    result = align('Send the report. Review the build.',
                   caption(*first, 'Send the report', 'Ava'),
                   caption(*second, 'Review the build', 'Ben'))
    assert result['speaker_attribution'] == 'unavailable'
    assert not any(part.get('speaker_name') for part in result['segments'])
    assert result['text'] == 'Send the report. Review the build.'


def test_capture_buffer_point_observation_stays_unknown_when_conflicting():
    import json
    from pathlib import Path
    import subprocess
    import sys
    capture = subprocess.check_output([sys.executable, '-c', '''
import json
from captions import CaptionBuffer
buffer = CaptionBuffer('meet')
buffer.ingest({'rows': [
 {'id': 1, 'start': 1, 'end': 5, 'name': 'Ava', 'text': 'Send the report'},
 {'id': 2, 'start': 3, 'end': 3, 'name': 'Ben', 'text': 'Review the build'}]}, 1, 10)
print(json.dumps(buffer.document('618e8480-0ba5-49f4-a949-941a69fb6b98', 'meet', 10)))
'''], cwd=Path(__file__).resolve().parents[1] / 'meeting-bot', text=True)
    evidence = validate_caption_artifact(json.loads(capture), '618e8480-0ba5-49f4-a949-941a69fb6b98', 'meet', 10)
    result = align_speakers([{'start': 0, 'end': 10, 'text': 'Send the report. Review the build.'}], evidence)
    assert result['speaker_attribution'] == 'unavailable'
    assert result['speaker_coverage'] == 0


def test_isolated_and_same_speaker_points_remain_usable():
    result = align('Send the report. Review the build.',
                   caption(1, 5, 'Send the report', 'Ava'),
                   caption(3, 3, 'Review the build', 'Ava'))
    assert result['speaker_coverage'] == 1
    assert {part.get('speaker_name') for part in result['segments']} == {'Ava'}


def test_original_segments_and_timestamps_survive_across_chunks():
    segments = [{'start': 0, 'end': 300, 'text': 'We shipped the fix. Maybe another.'},
                {'start': 300, 'end': 347, 'text': 'Let us write documentation.\n'}]
    value = artifact(caption(12, 19, 'We shipped the fix', 'Ava'),
                     caption(308, 312, 'Let us write documentation', 'Ben'), status='partial')
    result = align_speakers(segments, validate_caption_artifact(value, EXECUTION_ID, 'meet', 347))
    assert result['speaker_attribution'] == 'partial'
    assert [part.get('speaker_name') for part in result['segments']] == ['Ava', None, 'Ben']
    assert ''.join(part['text'] for part in result['segments'][:2]) == segments[0]['text']
    assert result['segments'][2]['text'] == segments[1]['text']
    assert result['segments'][1]['end'] == result['segments'][2]['start'] == 300
    assert result['segments'][2]['end'] == 347
    assert result['text'] == '\n'.join(segment['text'] for segment in segments)


def test_caption_observed_outside_coarse_asr_time_window_stays_unknown():
    segments = [{'start': 0, 'end': 20, 'text': 'We will review the delivery.'}]
    evidence = validate_caption_artifact(artifact(caption(60, 65, 'We will review the delivery', 'Ava')),
                                         EXECUTION_ID, 'meet', 90)
    assert align_speakers(segments, evidence)['speaker_attribution'] == 'unavailable'


def test_teams_source_is_retained_and_unrecognized_artifact_fields_are_removed():
    text = 'I can review this document.'
    turn = {**caption(1, 4, text, 'Nía'), 'source': 'teams_caption', 'email': 'discard@example.com'}
    value = {**artifact(turn), 'provider': 'teams', 'extra': 'discard'}
    evidence = validate_caption_artifact(value, EXECUTION_ID, 'teams', 60)
    assert 'extra' not in evidence and 'email' not in evidence['turns'][0]
    result = align_speakers([{'start': 0, 'end': 60, 'text': text}], evidence)
    assert result['segments'][0]['speaker_source'] == 'teams_caption'


def test_repeated_speech_near_input_limit_stays_unattributed():
    repeated = 'one two three four ' * 10_000
    result = align(repeated, caption(1, 30, repeated, 'Ava'))
    assert result['speaker_attribution'] == 'unavailable'
    assert result['segments'] == [{'start': 0, 'end': 300, 'text': repeated}]


def test_excessive_alignment_fragments_fall_back_to_plain_asr(monkeypatch):
    monkeypatch.setattr('speaker_alignment.MAX_SEGMENTS', 2)
    text = 'Schedule the next meeting. Choose the earlier date. Share the calendar invitation.'
    result = align(text, caption(1, 3, 'Schedule the next meeting', 'Ava'),
                   caption(3, 7, 'Choose the earlier date', 'Ben'),
                   caption(7, 13, 'Share the calendar invitation', 'Ava'))
    assert result['speaker_attribution'] == 'unavailable'
    assert result['segments'] == [{'start': 0, 'end': 300, 'text': text}]


@pytest.mark.parametrize('field, value', [
    ('start', float('nan')), ('start', -1), ('start', True), ('start', 5),
    ('end', float('inf')), ('end', 331), ('end', 10 ** 600), ('end', '2'),
    ('speaker_name', 'Ava\nBen:'), ('speaker_name', '<script>'),
    ('speaker_name', 'Ava\u202e'), ('speaker_name', 'Ava\u2028Ben'),
    ('speaker_name', 'You'), ('speaker_name', '(You)'), ('speaker_name', 'Speaker 1'),
    ('speaker_name', 'Unknown speaker'), ('speaker_name', 'A' * 121),
    ('speaker_id', 'A' * 201), ('source', 'teams_caption'), ('text', 'a' * 250_001),
])
def test_rejects_invalid_turn_fields(field, value):
    turn = caption(1, 4, 'One two three', 'Ava')
    turn[field] = value
    with pytest.raises(ValueError):
        validate_caption_artifact(artifact(turn), EXECUTION_ID, 'meet', 300)


def test_rejects_invalid_metadata_and_out_of_order_turns():
    first, second = caption(4, 5, 'One two three', 'Ava'), caption(1, 2, 'Four five six', 'Ben')
    for value in [artifact(first, second), artifact(first, status='unavailable'),
                  {**artifact(first), 'schema_version': True},
                  {**artifact(first), 'execution_id': str(uuid.uuid4())},
                  {**artifact(first), 'provider': 'teams'},
                  artifact(*([first] * 10_001))]:
        with pytest.raises(ValueError):
            validate_caption_artifact(value, EXECUTION_ID, 'meet', 300)


def test_unavailable_transcript_keeps_segments_and_adds_approximate_times():
    segments = [{'start': 0, 'end': 20, 'text': '  First line.\n'},
                {'start': 30, 'end': 40, 'text': ' Next line. '}]
    evidence = validate_caption_artifact(artifact(status='unavailable'), EXECUTION_ID, 'meet', 40)
    for sidecar in [None, evidence]:
        result = align_speakers(segments, sidecar)
        assert result['speaker_attribution'] == 'unavailable'
        assert result['speaker_coverage'] == 0.0
        assert result['segments'] == segments
        assert result['text'] == '\n'.join(segment['text'] for segment in segments)
        assert transcript_text(segments) == '[00:00:00] First line.\n[00:00:30] Next line.'


LONG_AVA = ('We reviewed the weekly numbers for the campaign and the install rate held steady while '
            'the trial conversion stayed lower than the benchmark we agreed on last month')
LONG_BEN = ('I will send the updated report with the organic figures by Friday and then we can decide '
            'whether the budget should move toward the newer creative batch next week')


def test_fuller_captions_become_the_transcript_with_every_line_named():
    # The ASR chunk worded things differently and dropped half the conversation.
    asr = 'We looked at weekly numbers, install rate steady. Report comes Friday.'
    result = align(asr, caption(60, 75, LONG_AVA, 'Ava'), caption(74, 90, LONG_BEN, 'Ben', speaker_id='ben-id'),
                   caption(91, 92, 'Thanks everyone', 'Ava'))
    parts = result['segments']
    assert [part['speaker_name'] for part in parts] == ['Ava', 'Ben', 'Ava']
    assert [part['text'] for part in parts] == [LONG_AVA, LONG_BEN, 'Thanks everyone']
    assert {part['speaker_source'] for part in parts} == {'google_meet_caption'}
    assert {part['speaker_match'] for part in parts} == {'caption_text_match'}
    assert parts[1].get('speaker_id') == 'ben-id' and 'speaker_id' not in parts[0]
    assert result['speaker_attribution'] == 'platform_captions' and result['speaker_coverage'] == 1.0
    assert result['text'] == '\n'.join(part['text'] for part in parts)
    # A caption row revised after the next speaker began must not overlap it.
    assert all(a['start'] <= a['end'] <= b['start'] for a, b in zip(parts, parts[1:]))
    assert transcript_text(parts).startswith('[00:01:00] Ava: We reviewed') and '\n[00:01:15] Ben: I will send' in transcript_text(parts)


def test_transcript_preserves_a_timestamp_already_present_and_uses_corroborated_name():
    segments = [{'start': 0, 'text': '[00:00:12] Ready to ship.', 'speaker_name': 'Ava',
                 'speaker_roster_name': 'Ava Chen', 'speaker_source': 'google_meet_caption',
                 'speaker_match': 'caption_text_match'}]
    assert transcript_text(segments) == '[00:00:12] Ava Chen: Ready to ship.'


def test_consecutive_rows_from_one_speaker_read_as_one_turn():
    half = len(LONG_AVA.split()) // 2
    first, second = ' '.join(LONG_AVA.split()[:half]), ' '.join(LONG_AVA.split()[half:])
    result = align('Short chunk.', caption(10, 12, first, 'Ava'), caption(13, 15, second, 'Ava'),
                   caption(16, 30, LONG_BEN, 'Ben'), caption(200, 201, 'One more thing before we close', 'Ben'))
    parts = result['segments']
    assert [(part['speaker_name'], part['text']) for part in parts[:2]] == [('Ava', LONG_AVA), ('Ben', LONG_BEN)]
    # A long silence starts a new turn even for the same speaker.
    assert parts[2]['speaker_name'] == 'Ben' and parts[2]['start'] == 200


def test_partial_capture_is_labelled_partial_and_thin_captions_keep_the_asr_transcript():
    led = align('Short chunk.', caption(60, 75, LONG_AVA, 'Ava'), caption(76, 90, LONG_BEN, 'Ben'), status='partial')
    assert led['speaker_attribution'] == 'partial' and led['speaker_coverage'] == 1.0
    asr = ' '.join([LONG_AVA, LONG_BEN, 'After that the group agreed to pause the older videos and revisit pricing in January'])
    thin = align(asr, caption(60, 75, LONG_AVA, 'Ava'))
    assert thin['text'] == asr
    assert thin['speaker_attribution'] == 'partial' and thin['speaker_coverage'] < 1


def test_caption_lines_that_meet_shows_again_appear_once():
    line = ('Yeah I think the important thing to know about our company is that we focus on retention and '
            'monetisation rather than acquisition and that shapes every decision we make about pricing')
    grown = line + ' and about which markets we enter first next year'
    result = align('Short chunk.',
                   caption(10, 20, line, 'Asya'),
                   caption(21, 22, 'Right', 'Sam'),
                   caption(23, 40, grown, 'Asya'),            # the same line, grown longer
                   caption(41, 42, line, 'Asya'),             # shown again after it scrolled
                   caption(60, 75, LONG_BEN, 'Sam'),
                   caption(80, 95, ' '.join(grown.split()[12:]) + ' and that is all', 'Asya'))  # re-shows the tail
    text = result['text']
    assert text.count('focus on retention') == 1
    assert text.count('which markets we enter first') == 1
    assert 'and that is all' in text
    assert [part['speaker_name'] for part in result['segments']][0] == 'Asya' and result['segments'][-1]['speaker_name'] == 'Asya'
    assert 'Right' in text and LONG_BEN in text
    assert all(a['start'] <= a['end'] <= b['start'] for a, b in zip(result['segments'], result['segments'][1:]))


def test_a_repeat_long_after_the_line_is_kept_as_new_speech():
    line = 'We should revisit the pricing page experiment once the January numbers are in and agreed'
    result = align('Short chunk.', caption(10, 20, line, 'Ava'), caption(30, 45, LONG_BEN, 'Ben'),
                   caption(900, 910, line, 'Ava'), caption(911, 930, LONG_AVA, 'Ava'), duration=1000)
    assert result['text'].count('revisit the pricing page') == 2


def test_caption_led_transcripts_give_the_summariser_named_dialogue():
    from speech import _dialogue
    led = align('Short chunk.', caption(60, 75, LONG_AVA, 'Ava'), caption(76, 90, LONG_BEN, 'Ben'))
    assert led['speaker_coverage'] == 1
    turns = _dialogue(led['text'], led['segments'])
    assert [turn['speaker_name'] for turn in turns] == ['Ava', 'Ben']
    matched = align(' '.join([LONG_AVA, LONG_BEN, 'After that the group agreed to pause the older videos and revisit pricing in January']),
                    caption(60, 75, LONG_AVA, 'Ava'))
    assert matched['speaker_coverage'] < 1
    assert [turn['speaker_name'] for turn in _dialogue(matched['text'], matched['segments'])] == ['Ava', None]


def test_calendar_display_names_only_corroborate_unique_full_caption_labels():
    from cloud_processing import attributed_transcript
    attendees = ['a@northwind.example', 'b@northwind.example', 'c@northwind.example',
                 'd@northwind.example', 'guest@example.com', 'quinn@northwind.example']
    names = dict(zip(attendees, ['Avery Stone', 'Andrew Chang', 'Sam Lee', 'Sam Lee', 'Guest 7', 'Quinn Harper']))
    labels = ['avery stone', 'Andy Chang', 'Sam Lee', 'Quinn', 'Other Person']
    segments = [{'start': 0, 'end': 10, 'text': 'Send the report. Review the build. Confirm the proposal. Check the dates. Share the slides.'}]
    turns = [caption(index, index + 1, text.strip(), label) for index, (text, label) in enumerate(zip(segments[0]['text'].split('.')[:-1], labels))]
    result = attributed_transcript(segments, validate_caption_artifact(artifact(*turns), EXECUTION_ID, 'meet', 10), attendees, names)
    assert [part['speaker_name'] for part in result['segments']] == labels
    assert [part.get('speaker_roster_name') for part in result['segments']] == ['Avery Stone', None, None, None, None]
    assert result['speaker_coverage'] == 1


def test_matching_calendar_names_do_not_label_unknown_words_or_colliding_caption_ids():
    from cloud_processing import attributed_transcript
    attendee_names = {'a@example.com': 'Avery Stone'}
    text = 'Send the report. Unmatched words here. Share the slides.'
    segments = [{'start': 0, 'end': 10, 'text': text}]
    turns = [caption(0, 1, 'Send the report', 'Avery Stone', speaker_id='one'),
             caption(2, 3, 'Share the slides', 'AVERY STONE', speaker_id='two')]
    result = attributed_transcript(segments, validate_caption_artifact(artifact(*turns), EXECUTION_ID, 'meet', 10), list(attendee_names), attendee_names)
    assert [part.get('speaker_name') for part in result['segments']] == ['Avery Stone', None, 'AVERY STONE']
    assert not any('speaker_roster_name' in part for part in result['segments'])
    unavailable = attributed_transcript(segments, None, list(attendee_names), attendee_names)
    assert not any('speaker_name' in part or 'speaker_roster_name' in part for part in unavailable['segments'])


def test_an_explicit_request_naming_an_invited_person_sets_the_owner():
    from speech import _grounded_owner, attendee_context
    context = attendee_context(['harper@northwind.example', 'avery@northwind.example'])
    evidence = 'But I would ask harper to already test the registration experience in the current website'
    text = 'Intro. ' + evidence + '. Thanks.'
    assert _grounded_owner('harper', evidence, text, context, 'test the registration experience') == 'harper@northwind.example' or \
        _grounded_owner('harper', evidence, text, context, 'test the registration experience')
    assert _grounded_owner('harper', 'Harper will not test the registration experience', text + ' Harper will not test the registration experience',
                           context, 'test the registration experience') == ''



@pytest.mark.parametrize('replacement', ['', 'In the meantime we can keep talking about our new marketing plans for the next several months'])
def test_caption_word_count_cannot_hide_a_missing_speaker_or_change_the_transcript(replacement):
    # The sidecar exceeds the old 80% threshold even if it omits a complete turn.
    absent = 'An uncaptioned guest explained the nightly approval workflow.'
    text = ' '.join([LONG_AVA, absent, LONG_BEN])
    result = align(text, caption(1, 15, LONG_AVA, 'Ava'),
                   caption(30, 60, (replacement + ' ' + LONG_BEN).strip(), 'Ben'))
    parts = result['segments']
    assert result['text'] == text == ''.join(part['text'] for part in parts)
    assert [(p.get('speaker_name'), p['text'].strip()) for p in parts] == [
        ('Ava', LONG_AVA), (None, absent), ('Ben', LONG_BEN)]
    assert result['speaker_attribution'] == 'partial' and result['speaker_coverage'] < 1


def test_similar_length_captions_cannot_reverse_the_meaning_of_a_commitment():
    speech = f'{LONG_AVA}. I will not purchase the plan. {LONG_BEN}'
    result = align(speech, caption(2, 55, speech.replace('will not', 'will now'), 'Ava'))
    assert result['text'] == speech == ''.join(p['text'] for p in result['segments'])
    assert any('not' in p['text'].split() and 'speaker_name' not in p for p in result['segments'])


def test_partial_alignment_excludes_overlapping_words_and_stale_snapshot_repeats():
    text = 'The report is final. Wait now a minute. We can publish tomorrow.'
    result = align(text,
                   caption(1, 6, 'The report is final. Wait now', 'Ava', word_starts=[1, 2, 3, 4, 5, 6]),
                   caption(5, 12, 'a minute. We can publish tomorrow.', 'Ben', word_starts=[5, 5.5, 6.1, 7, 8, 9]),
                   caption(60, 60, 'The report is final. Wait now', 'Ava'),
                   caption(60, 60, 'a minute. We can publish tomorrow.', 'Ben'))
    assert [(p.get('speaker_name'), p['text'].strip()) for p in result['segments']] == [
        ('Ava', 'The report is final.'), (None, 'Wait now a minute.'), ('Ben', 'We can publish tomorrow.')]


def test_ambiguous_caption_speaker_ids_cannot_be_deduplicated_into_one_label():
    result = align('Please check these numbers.',
                   caption(1, 4, 'Please check these numbers.', 'Ava', speaker_id='person-1'),
                   caption(5, 8, 'Please check these numbers.', 'Ava', speaker_id='person-2'))
    assert result['speaker_attribution'] == 'unavailable'


def test_exact_anchor_can_recover_adjacent_repeated_words_but_not_cross_a_missing_phrase():
    text = 'Every week we review the dashboard. Missing detail. Every week we review the charts.'
    result = align(text, caption(1, 4, 'Every week we review the dashboard.', 'Ava'),
                   caption(8, 10, 'Every week we review the charts.', 'Ben'))
    assert [(p.get('speaker_name'), p['text'].strip()) for p in result['segments']] == [
        ('Ava', 'Every week we review the dashboard.'), (None, 'Missing detail.'),
        ('Ben', 'Every week we review the charts.')]


def test_hyphenated_terms_and_quotes_stay_intact_at_a_speaker_boundary():
    text = 'Please send the follow-up. “Great draft today!”'
    result = align(text, caption(1, 4, 'Please send the follow', 'Ava'),
                   caption(5, 9, 'Great draft today!', 'Ben'))
    assert [(p.get('speaker_name'), p['text'].strip()) for p in result['segments']] == [
        ('Ava', 'Please send the'), (None, 'follow-up.'), ('Ben', '“Great draft today!”')]
    assert text.split() == [word for p in result['segments'] for word in p['text'].split()]


def test_single_stale_caption_does_not_hide_an_entire_ordered_passage():
    asr = f'Brief delayed note. {LONG_AVA}. {LONG_BEN}'
    result = align(asr, caption(2, 30, LONG_AVA, 'Ava'), caption(31, 60, LONG_BEN, 'Ben'),
                   caption(61, 62, 'Brief delayed note.', 'Cleo'))
    assert [(p.get('speaker_name'), p['text'].strip()) for p in result['segments']] == [
        (None, 'Brief delayed note.'), ('Ava', LONG_AVA + '.'), ('Ben', LONG_BEN)]


def test_revised_caption_keeps_observed_prefix_and_a_late_end_does_not_block_the_next_speaker():
    asr = 'I will send the update. One added detail. Please share the draft.'
    result = align(asr,
                   caption(1, 6, 'I will send the update.', 'Ava', word_starts=[1, 2, 3, 4, 5]),
                   caption(6, 25, 'I will send the update. One added detail.', 'Ava',
                           word_starts=[6, 6, 6, 6, 6, 7, 8, 9]),
                   caption(11, 15, 'Please share the draft.', 'Ben', word_starts=[11, 12, 13, 14]))
    assert [p['speaker_name'] for p in result['segments']] == ['Ava', 'Ben']
    assert result['speaker_coverage'] == 1


def test_delayed_revision_does_not_hide_an_intervening_exact_caption():
    text = 'Review the draft. I will send the revised plan today. Add a note.'
    first = caption(1, 23, 'Review the draft. Add a note.', 'Ava', word_starts=[1, 2, 3, 20, 21, 22])
    middle = caption(5, 12, 'I will send the revised plan today.', 'Ben', word_starts=[5, 6, 7, 8, 9, 10, 11])
    result = align(text, first, middle)
    assert [(p.get('speaker_name'), p['text'].strip()) for p in result['segments']] == [
        ('Ava', 'Review the draft.'), ('Ben', 'I will send the revised plan today.'), (None, 'Add a note.')]
    overlap = {**middle, 'start': 3, 'word_starts': [3, 4, 5, 6, 7, 8, 9]}
    disputed = align(text, first, overlap)
    assert any(not p.get('speaker_name') and 'draft' in p['text'] for p in disputed['segments'])
