import io
import json
import wave

import httpx
import pytest

from app import BridgeError, create_app, verify_firebase
from speech import SpeechError, _dialogue, _grounded_owner, attendee_context, summarize_text, transcribe_audio


def provider_notes(**fields):
    return {'title': 'Planning', 'summary': 'Decision: proceed.', 'key_points': [],
            'decisions': [], 'open_questions': [], 'has_meeting_content': True,
            'action_items': [], **fields}


@pytest.fixture(autouse=True)
def organization_config(monkeypatch):
    monkeypatch.setenv('REEL_FIREBASE_PROJECT', 'demo-reel')
    monkeypatch.setenv('REEL_ORGANIZATION_DOMAIN', 'northwind.example')
    monkeypatch.delenv('REEL_SPEECH_ALLOWED_DOMAIN', raising=False)
    monkeypatch.delenv('OPENAI_TRANSCRIPTION_MODEL', raising=False)
    monkeypatch.delenv('OPENAI_TRANSCRIPTION_MODEL_FILE', raising=False)


def wav(channels=1, width=2, rate=16000):
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as f:
        f.setnchannels(channels)
        f.setsampwidth(width)
        f.setframerate(rate)
        f.writeframes(b'\0' * (rate * channels * width))
    return buf.getvalue()


@pytest.fixture
def setup(monkeypatch):
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', 'owner@example.com')
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    requests = []
    claims = {'sub': 'uid', 'email': 'owner@example.com', 'email_verified': True,
              'iss': 'https://securetoken.google.com/demo-reel', 'aud': 'demo-reel'}
    def handler(req):
        requests.append(req)
        if req.url.path.endswith('/responses'):
            return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(provider_notes(action_items=[{'owner': '', 'task': 'Follow up', 'due': '', 'evidence': ''}]))}]}]})
        return httpx.Response(200, json={'text': 'Hello', 'languages': [{'code': 'en'}]})
    app = create_app(auth_verifier=lambda _: claims, speech_transport=httpx.MockTransport(handler))
    app.testing = True
    return app.test_client(), claims, requests


def transcribe(client, audio=None, **fields):
    return client.post('/transcription', headers={'Authorization': 'Bearer token'}, data={
        'audio': (io.BytesIO(wav() if audio is None else audio), 'meeting.wav'),
        'language': 'en', **fields}, content_type='multipart/form-data')


def test_transcription_protocol_and_auth(setup):
    client, claims, requests = setup
    assert client.post('/transcription').status_code == 401
    claims['email'] = 'other@example.com'
    assert transcribe(client).status_code == 403
    claims['email'] = 'owner@example.com'
    response = transcribe(client, title='Planning', previous_text='Earlier discussion', keywords='["Reel", "Alice"]')
    assert response.json == {'text': 'Hello', 'languages': [{'code': 'en'}], 'engine': 'OpenAI gpt-transcribe', 'model': 'gpt-transcribe', 'duration_seconds': 1.0}
    body = requests[0].content
    assert b'name="languages[]"' in body and b'name="keywords[]"' in body
    assert b'Earlier discussion' in body and b'name="language"' not in body
    assert requests[0].headers['authorization'] == 'Bearer secret-test'
    assert response.headers['Cache-Control'] == 'no-store'


def test_transcription_model_rotation_preserves_legacy_engine(setup, monkeypatch, tmp_path):
    client, _, requests = setup
    model_file = tmp_path / 'model'
    monkeypatch.setenv('OPENAI_TRANSCRIPTION_MODEL_FILE', str(model_file))
    monkeypatch.setenv('OPENAI_TRANSCRIPTION_MODEL', 'standalone-model')

    for model in ('configured-model-v1', 'configured-model-v2'):
        replacement = tmp_path / 'next-model'
        replacement.write_text(model + '\n')
        replacement.replace(model_file)
        response = transcribe(client)
        assert response.status_code == 200
        assert response.json['engine'] == 'OpenAI gpt-transcribe'
        assert response.json['model'] == model
        assert f'name="model"\r\n\r\n{model}\r\n'.encode() in requests[-1].content

    monkeypatch.delenv('OPENAI_TRANSCRIPTION_MODEL_FILE')
    response = transcribe(client)
    assert response.json['model'] == 'standalone-model'
    assert b'name="model"\r\n\r\nstandalone-model\r\n' in requests[-1].content


@pytest.mark.parametrize('bad_config', [None, '', 'embedded\nnewline', 'x' * 129, b'\xff'])
def test_bad_transcription_model_file_returns_service_error(setup, monkeypatch, tmp_path, bad_config):
    client, _, requests = setup
    model_file = tmp_path / 'model'
    if isinstance(bad_config, bytes):
        model_file.write_bytes(bad_config)
    elif bad_config is not None:
        model_file.write_text(bad_config)
    monkeypatch.setenv('OPENAI_TRANSCRIPTION_MODEL_FILE', str(model_file))
    monkeypatch.setenv('OPENAI_TRANSCRIPTION_MODEL', 'standalone-model')
    assert transcribe(client).status_code == 503
    assert not requests


@pytest.mark.parametrize('audio', [b'bad', wav(channels=2), wav(width=1), wav(rate=8000), wav()[:-10]])
def test_invalid_audio(setup, audio):
    assert transcribe(setup[0], audio).status_code == 400


def test_bounds_and_fields(setup):
    client = setup[0]
    assert transcribe(client, language='xx').status_code == 400
    assert transcribe(client, keywords='["bad\\nterm"]').status_code == 400
    assert transcribe(client, previous_text='x' * 1001).status_code == 400
    assert transcribe(client, audio=b'x' * (20 * 1024 * 1024 + 1)).status_code == 413
    assert client.post('/summary', json={'text': 'x' * 200001}, headers={'Authorization': 'Bearer token'}).status_code == 400
    assert client.post('/meetings', data=b'x' * (301 * 1024), headers={'Authorization': 'Bearer token'}).status_code == 413


def test_summary_full_input_and_structured_output(setup):
    client, _, requests = setup
    transcript = 'Beginning ' + 'x' * 190000 + ' final decision'
    response = client.post('/summary', json={'text': transcript, 'title': 'Planning', 'attendees': ['a@example.com']}, headers={'Authorization': 'Bearer token'})
    assert response.status_code == 200
    # Nobody took the task in the transcript, so it goes to whoever recorded the meeting.
    assert response.json['summary'].startswith('Outcome\nDecision: proceed.\n\nAction items\n• ')
    assert 'Suggested · ' in response.json['summary']
    assert 'Owner unconfirmed' not in response.json['summary']
    body = json.loads(requests[0].content)
    assert json.loads(body['input'])['transcript'] == transcript
    assert body['store'] is False and body['reasoning']['effort'] == 'medium'
    assert body['text']['format']['strict'] is True
    schema = body['text']['format']['schema']
    assert 'has_meeting_content' in schema['required']
    assert schema['properties']['has_meeting_content'] == {'type': 'boolean'}
    assert 'Approved' in body['instructions'] and 'Move it to Friday' in body['instructions']
    assert 'regardless of length or language' in body['instructions']
    assert 'outcome first' in body['instructions']
    assert 'only decisions explicitly agreed or approved' in body['instructions']
    assert 'recommendations' in body['instructions']
    assert 'owner or due date only when the transcript explicitly states it' in body['instructions']


def test_provider_errors_are_safe(monkeypatch):
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', 'owner@example.com')
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    claims = {'sub': 'uid', 'email': 'owner@example.com', 'email_verified': True, 'iss': 'https://securetoken.google.com/demo-reel', 'aud': 'demo-reel'}
    app = create_app(auth_verifier=lambda _: claims, speech_transport=httpx.MockTransport(lambda _: httpx.Response(500, text='private provider secret-test')))
    response = transcribe(app.test_client())
    assert response.status_code == 502
    assert b'private' not in response.data and b'secret-test' not in response.data


def test_duration_and_absolute_request_limit(setup):
    client = setup[0]
    stream = io.BytesIO()
    with wave.open(stream, 'wb') as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(16000)
        f.writeframes(b'\0' * (600 * 32000 + 2))
    assert transcribe(client, stream.getvalue()).status_code == 400
    assert client.post('/transcription', data=b'x' * (21 * 1024 * 1024 + 1),
                       content_type='multipart/form-data; boundary=a',
                       headers={'Authorization': 'Bearer token'}).status_code == 413


@pytest.mark.parametrize(('domain', 'project'), [
    ('northwind.example', 'demo-reel'),
    ('cedar.example', 'cedar-meetings'),
])
def test_speech_domain_does_not_expand_calendar_or_notion_access(setup, monkeypatch, domain, project):
    client, claims, _ = setup
    monkeypatch.setenv('REEL_ORGANIZATION_DOMAIN', domain)
    monkeypatch.setenv('REEL_FIREBASE_PROJECT', project)
    claims.update(email=f'newmember@{domain}', aud=project, iss=f'https://securetoken.google.com/{project}')
    assert transcribe(client).status_code == 403
    monkeypatch.setenv('REEL_SPEECH_ALLOWED_DOMAIN', 'other.example')
    assert transcribe(client).status_code == 403
    claims['email'] = 'newmember@other.example'
    assert transcribe(client).status_code == 403
    monkeypatch.setenv('REEL_SPEECH_ALLOWED_DOMAIN', domain)
    claims['email'] = f'newmember@{domain}'
    assert transcribe(client).status_code == 200
    assert client.get('/calendar/settings', headers={'Authorization': 'Bearer token'}).status_code == 403
    assert client.post('/notion/preview', json={}, headers={'Authorization': 'Bearer token'}).status_code == 403
    claims['email'] = f'newmember@{domain}.evil'
    assert transcribe(client).status_code == 403
    claims['email'] = f'newmember@{domain}'
    claims['email_verified'] = False
    assert transcribe(client).status_code == 403


def test_default_firebase_verifier_applies_domain_only_for_speech(monkeypatch):
    monkeypatch.setenv('REEL_SPEECH_ALLOWED_DOMAIN', 'northwind.example')
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', 'beta@northwind.example')
    claims = {'sub': 'new-user', 'email': 'newmember@northwind.example', 'email_verified': True,
              'iss': 'https://securetoken.google.com/demo-reel', 'aud': 'demo-reel'}
    monkeypatch.setattr('app.require_current_team_session', lambda *_: None)
    monkeypatch.setattr('google.oauth2.id_token.verify_firebase_token', lambda *a, **k: claims)
    assert verify_firebase('token', speech=True) == claims
    with pytest.raises(BridgeError):
        verify_firebase('token')


def test_in_process_transcription_function(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    requests = []
    def handler(req):
        requests.append(req)
        return httpx.Response(200, json={'text': 'Hello', 'languages': [{'code': 'en'}]})
    result = transcribe_audio(wav(), 'en', 'Planning', ['Reel'], 'Earlier', httpx.MockTransport(handler))
    assert result == {'text': 'Hello', 'languages': [{'code': 'en'}], 'engine': 'OpenAI gpt-transcribe', 'model': 'gpt-transcribe', 'duration_seconds': 1.0}
    assert b'Earlier' in requests[0].content and b'name="keywords[]"' in requests[0].content
    with pytest.raises(SpeechError, match='Invalid transcription context'):
        transcribe_audio(wav(), 'xx')


def test_in_process_summary_function(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    requests = []
    notes = provider_notes(action_items=[{'owner': 'Alice', 'task': 'Follow up', 'due': 'Friday', 'evidence': 'Alice will follow up on Friday.'}])
    def handler(req):
        requests.append(req)
        return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]})
    text = 'Alice will follow up on Friday.'
    result = summarize_text(text, 'Planning', ['alice@example.com'], httpx.MockTransport(handler))
    assert result['summary'] == 'Outcome\nDecision: proceed.\n\nAction items\n• Alice: Follow up (due: Friday)'
    assert json.loads(json.loads(requests[0].content)['input'])['transcript'] == text
    with pytest.raises(SpeechError, match='Invalid summary content'):
        summarize_text('Discussion', attendees=['not-an-email'])


@pytest.mark.parametrize('classification', [False, True, 'false', 0, None])
def test_summary_classification_contract(monkeypatch, classification):
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', 'owner@example.com')
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    claims = {'sub': 'uid', 'email': 'owner@example.com', 'email_verified': True,
              'iss': 'https://securetoken.google.com/demo-reel', 'aud': 'demo-reel'}
    notes = provider_notes(title='Meeting', summary='A decision', has_meeting_content=classification)
    def handler(req):
        return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]})
    client = create_app(auth_verifier=lambda _: claims, speech_transport=httpx.MockTransport(handler)).test_client()
    response = client.post('/summary', json={'text': 'Approved'}, headers={'Authorization': 'Bearer token'})
    if classification is False:
        assert response.status_code == 422 and response.json['code'] == 'meeting_review_required'
        assert 'summary' not in response.json and response.headers['Cache-Control'] == 'no-store'
    elif classification is True:
        assert response.status_code == 200 and response.json['summary'] == 'Outcome\nA decision'
    else:
        assert response.status_code == 502


def test_summary_missing_classification_fails_closed(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    notes = {'title': 'Meeting', 'summary': 'A decision', 'action_items': []}
    transport = httpx.MockTransport(lambda req: httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]}))
    with pytest.raises(SpeechError, match='invalid response'):
        summarize_text('Approved', transport=transport)


@pytest.mark.parametrize('text', ['OK', 'ok.', 'Okay.', ' OKAY!? ', 'okay…'])
def test_acknowledgement_only_is_reviewed_even_when_model_says_content(monkeypatch, text):
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', 'owner@example.com')
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    claims = {'sub': 'uid', 'email': 'owner@example.com', 'email_verified': True,
              'iss': 'https://securetoken.google.com/demo-reel', 'aud': 'demo-reel'}
    notes = provider_notes(title='Meeting', summary='Acknowledged.')
    transport = httpx.MockTransport(lambda req: httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]}))
    client = create_app(auth_verifier=lambda _: claims, speech_transport=transport).test_client()
    response = client.post('/summary', json={'text': text}, headers={'Authorization': 'Bearer token'})
    assert response.status_code == 422 and response.json['code'] == 'meeting_review_required'
    assert 'summary' not in response.json and response.headers['Cache-Control'] == 'no-store'


@pytest.mark.parametrize('text', ['Approved.', 'Move it to Friday.'])
def test_short_decisions_remain_deliverable(monkeypatch, text):
    monkeypatch.setenv('REEL_ALLOWED_EMAILS', 'owner@example.com')
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    claims = {'sub': 'uid', 'email': 'owner@example.com', 'email_verified': True,
              'iss': 'https://securetoken.google.com/demo-reel', 'aud': 'demo-reel'}
    notes = provider_notes(title='Meeting', summary=text)
    transport = httpx.MockTransport(lambda req: httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]}))
    client = create_app(auth_verifier=lambda _: claims, speech_transport=transport).test_client()
    response = client.post('/summary', json={'text': text}, headers={'Authorization': 'Bearer token'})
    assert response.status_code == 200 and response.json['summary'] == 'Outcome\n' + text


@pytest.mark.parametrize(('owner', 'evidence'), [
    ('Vaibhav', 'Thank you, Vaibhav. I will share the build tomorrow.'),
    ('Wahid', 'Thank you, Vaibhav. I will share the build tomorrow.'),
    ('Wahid', 'Wahid will share the build tomorrow.'),
])
def test_misheard_or_unsupported_owner_remains_unconfirmed(monkeypatch, owner, evidence):
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    notes = provider_notes(action_items=[{'owner': owner, 'task': 'Share the build', 'due': 'Tomorrow', 'evidence': evidence}])
    transport = httpx.MockTransport(lambda req: httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]}))
    result = summarize_text('Thank you, Vaibhav. I will share the build tomorrow.', attendees=['wahid@example.com'], transport=transport)
    assert result['action_items'] == [{'owner': '', 'task': 'Share the build', 'due': 'Tomorrow'}]
    assert 'Vaibhav' not in result['summary']
    assert 'Owner unconfirmed: Share the build' in result['summary']


def test_roster_names_and_compact_sections_preserve_decisions_and_uncertainty(monkeypatch):
    from speech import attendee_keywords
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')
    requests = []
    notes = provider_notes(summary='Release approved; attribution still needs checking.',
        key_points=[{'topic': 'Revenue', 'detail': 'SDK and server reporting may overlap.'}],
        decisions=['Do not scale until reporting is verified.'], open_questions=['India or Philippines remains undecided.'],
        action_items=[{'owner': 'Wahid', 'task': 'Share the build', 'due': 'Tomorrow', 'evidence': 'Wahid, share the build tomorrow.'}])
    def handler(req):
        requests.append(req)
        return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [{'type': 'output_text', 'text': json.dumps(notes)}]}]})
    names = {'wahid@example.com': 'Wahid Khan'}
    result = summarize_text('Wahid, share the build tomorrow.', attendees=['wahid@example.com'], attendee_names=names, transport=httpx.MockTransport(handler))
    assert result['action_items'][0]['owner'] == 'Wahid Khan'
    assert result['summary'] == ('Outcome\nRelease approved; attribution still needs checking.'
        '\n\nKey points\n• Revenue: SDK and server reporting may overlap.'
        '\n\nDecisions\n• Do not scale until reporting is verified.'
        '\n\nAction items\n• Wahid Khan: Share the build (due: Tomorrow)'
        '\n\nOpen questions\n• India or Philippines remains undecided.')
    context = json.loads(json.loads(requests[0].content)['input'])
    assert context['attendee_context'] == [{'email': 'wahid@example.com', 'name_hint': 'Wahid Khan'}]
    assert context['speaker_attribution'] == 'unavailable'
    assert attendee_keywords(['wahid@example.com', 'avery.smith@example.com'], names) == ['Wahid Khan', 'wahid', 'avery smith']


@pytest.mark.parametrize('evidence', [
    'Thanks, Wahid. I will share the build tomorrow.',
    'I spoke to Wahid. I will share the build tomorrow.',
    'Wahid will not share the build tomorrow.',
])
def test_an_attendee_mention_alone_does_not_assign_an_action(evidence):
    from speech import _grounded_owner, attendee_context
    context = attendee_context(['wahid@example.com'])
    assert _grounded_owner('Wahid', evidence, evidence, context, 'Share the build') == ''


def test_owner_excerpt_must_name_one_person_and_match_whole_words():
    from speech import _grounded_owner, attendee_context
    context = attendee_context(['alice.jones@example.com', 'alice.smith@example.com'])
    assert _grounded_owner('Alice Jones', 'Alice will send it.', 'Alice will send it.', context, 'Send it') == ''
    context = attendee_context(['alice@example.com'])
    assert _grounded_owner('Alice', 'alice will send it.', 'Malice will send it.', context, 'Send it') == ''
    assert _grounded_owner('Alice', 'Alice will send it.', 'Alice will send it.', context, 'Send it') == 'Alice'
    assert _grounded_owner('Alice', 'Alice, please send it.', 'Alice, please send it.', context, 'Send it') == 'Alice'
    quote = 'Alice will review it. I will send the build.'
    assert _grounded_owner('Alice', quote, quote, context, 'Send the build') == ''
    quote = 'Alice will send the contract. I will send the build.'
    assert _grounded_owner('Alice', quote, quote, context, 'Send the build') == ''
    quote = 'Alice will send the contract, and I will send the build.'
    assert _grounded_owner('Alice', quote, quote, context, 'Send the build') == ''
    quote = 'We will not delay. Alice will send it.'
    assert _grounded_owner('Alice', quote, quote, context, 'Send it') == 'Alice'
    context = attendee_context(['bo@example.com'], {'bo@example.com': 'Bo'})
    assert _grounded_owner('Bo', 'Bo will send it.', 'Bo will send it.', context, 'Send it') == 'Bo'


def test_duplicate_email_casing_and_unusable_spelling_hints_do_not_block_recognition():
    from speech import _grounded_owner, attendee_context, attendee_keywords
    context = attendee_context(['Alice@example.com', 'alice@example.com'])
    assert _grounded_owner('Alice', 'Alice will send it.', 'Alice will send it.', context, 'Send it') == 'Alice'
    assert attendee_keywords(['bad', 'alice@example.com'], {'other@example.com': 'Other', 'alice@example.com': 'Bad\nName'}) == ['alice']


def speaker_turn(text, speaker=None, start=0, **fields):
    turn = {'start': start, 'end': start + 10, 'text': text}
    if speaker is not None:
        turn.update(speaker_name=speaker, speaker_source='google_meet_caption', speaker_match='caption_text_match')
    return {**turn, **fields}


@pytest.fixture
def speaker_notes(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')

    def summarize(text, turns, *, owner='Avery', task='Send the build', evidence='', names=None, default_owner=None):
        names = {'avery@example.com': 'Avery Stone', 'bo@example.com': 'Bo Novak'} if names is None else names
        notes = provider_notes(action_items=[{'owner': owner, 'task': task, 'due': '', 'evidence': evidence}])
        requests = []

        def handler(req):
            requests.append(json.loads(req.content))
            return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [
                {'type': 'output_text', 'text': json.dumps(notes)}]}]})

        result = summarize_text(text, attendees=list(names), attendee_names=names,
                                speaker_turns=turns, default_owner=default_owner, transport=httpx.MockTransport(handler))
        return result['action_items'][0]['owner'], json.loads(requests[0]['input']), requests[0]['instructions']

    return summarize


def test_matched_speaker_dialogue_is_sent_to_provider(speaker_notes):
    commitment = 'I will send the build tomorrow.'
    turns = [speaker_turn('Agreed. ', 'Bo Novak', speaker_source='teams_caption', speaker_id='platform-private-id'),
             speaker_turn(commitment, 'Avery Stone', 10), speaker_turn('Thanks.', start=20)]
    owner, context, instructions = speaker_notes('Agreed. ' + commitment + '\nThanks.', turns, evidence=commitment)
    assert owner == 'Avery Stone'
    assert context['speaker_attribution'] == 'caption_text_match'
    assert context['dialogue'] == [
        {'text': 'Agreed. ', 'speaker_name': 'Bo Novak', 'speaker_source': 'teams_caption', 'speaker_match': 'caption_text_match'},
        {'text': commitment, 'speaker_name': 'Avery Stone', 'speaker_source': 'google_meet_caption', 'speaker_match': 'caption_text_match', 'speaker_roster_name': 'Avery Stone'},
        {'text': 'Thanks.', 'speaker_name': None},
    ]
    assert 'caption_text_match' in instructions and 'roster order' in instructions
    assert 'null speaker_name' in instructions and 'not proof of an email identity' in instructions


@pytest.mark.parametrize('unsafe_metadata', [
    {'speaker_source': 'calendar_roster'}, {'speaker_source': {}}, {'speaker_match': 'speaker_guess'},
    {'speaker_name': 'Avery\nStone'}, {'speaker_name': 'Avery\u200fStone'}, {'speaker_name': 'A' * 121},
])
def test_invalid_speaker_labels_are_unknown(speaker_notes, unsafe_metadata):
    commitment = 'I can send the build.'
    turns = [speaker_turn('Approved.', 'Bo Novak'), speaker_turn(commitment, 'Avery Stone', 10, **unsafe_metadata)]
    owner, context, _ = speaker_notes('Approved.\n' + commitment, turns, evidence=commitment)
    assert owner == ''
    assert context['dialogue'][1] == {'text': commitment, 'speaker_name': None}


@pytest.mark.parametrize('turns', [
    None, {}, [None], [speaker_turn('I will send the build.', start=0)],
    [speaker_turn('Changed transcript.', 'Avery Stone')],
    [speaker_turn('I will send', 'Avery Stone')],
    [speaker_turn('the build.', 'Avery Stone'), speaker_turn('I will send', 'Avery Stone', 10)],
    [speaker_turn('I will send', 'Avery Stone'), speaker_turn('the build.', 'Avery Stone', 5)],
    [speaker_turn('I will send the build.', 'Avery Stone', end=float('inf'))],
    [None] * 5001,
])
def test_incomplete_or_invalid_dialogue_uses_the_legacy_summary_input(speaker_notes, turns):
    text = 'I will send the build.'
    assert speaker_notes(text, turns, evidence=text) == speaker_notes(text, None, evidence=text)
    owner, context, _ = speaker_notes(text, turns, evidence=text)
    assert owner == '' and context['speaker_attribution'] == 'unavailable' and context['transcript'] == text
    assert 'dialogue' not in context


@pytest.mark.parametrize(('text', 'evidence', 'task', 'expected'), [
    ('I can send the build.', 'I can send the build.', 'Send the build', 'Avery Stone'),
    ('I’ll send the build tomorrow.', 'I’ll send the build', 'Send the build', 'Avery Stone'),
    ('I will not send the build.', 'I will not send the build.', 'Send the build', ''),
    ('If approved, I will send the build.', 'I will send the build', 'Send the build', ''),
    ('I will send the build if approved.', 'I will send the build', 'Send the build', ''),
    ('I will send the build?', 'I will send the build', 'Send the build', ''),
    ('Bo said I will send the build.', 'I will send the build', 'Send the build', ''),
    ('I will send the build.', 'I will send the build.', 'Send the build and invite Bo', 'Avery Stone'),
    ('I will send the new build.', 'I will send the new build.', 'Send the build', 'Avery Stone'),
])
def test_first_person_ownership_requires_a_whole_unconditional_commitment(speaker_notes, text, evidence, task, expected):
    owner, _, _ = speaker_notes(text, [speaker_turn(text, 'Avery Stone')], evidence=evidence, task=task)
    assert owner == expected


@pytest.mark.parametrize(('turns', 'evidence', 'names'), [
    ([speaker_turn('I will send the build.', 'Bo Novak')], 'I will send the build.', None),
    ([speaker_turn('I will send the build.', 'Avery')], 'I will send the build.', None),
    ([speaker_turn('I will send the build.', 'Avery Jones')], 'I will send the build.', None),
    ([speaker_turn('I will send the build.', 'Avery Stone')], 'I will send the build.', {'avery.stone@example.com': 'Avery'}),
    ([speaker_turn('I will send the build.', 'Avery Stone')], 'I will send the build.',
     {'avery@example.com': 'Avery Stone', 'another@example.com': 'Avery Stone'}),
    ([speaker_turn('I will send the build.', 'Avery Stone'), speaker_turn('Thanks.', 'Avery', 10)], 'I will send the build.',
     {'avery@example.com': 'Avery Stone', 'avery.smith@example.com': 'Avery Smith'}),
    ([speaker_turn('Avery, can you check the release?', 'Bo Novak'), speaker_turn('I will send the build.', start=10)],
     'I will send the build.', None),
    ([speaker_turn('I will send', 'Avery Stone'), speaker_turn('the build.', 'Bo Novak', 10)], 'I will send the build.', None),
    ([speaker_turn('I will send the build.', 'Avery Stone'), speaker_turn('I will send the build.', 'Bo Novak', 10)],
     'I will send the build.', None),
    ([speaker_turn('I will send the build.', 'Avery Stone', speaker_id='first'),
      speaker_turn('Thanks.', 'Avery Stone', 10, speaker_id='second')], 'I will send the build.', None),
])
def test_first_person_ownership_requires_a_unique_speaker_and_roster_match(speaker_notes, turns, evidence, names):
    owner, context, _ = speaker_notes(' '.join(turn['text'] for turn in turns), turns, evidence=evidence, names=names)
    assert context['speaker_attribution'] == 'caption_text_match' and owner == ''


def test_first_person_owner_uses_explicit_calendar_name_without_inferring_email():
    context = attendee_context(['a@example.com', 'avery.stone@example.com'], {'a@example.com': 'Avery Stone'})
    text = 'I will send the build.'
    dialogue = _dialogue(text, [speaker_turn(text, 'Avery Stone')])
    assert _grounded_owner('a@example.com', text, text, context, 'Send the build', dialogue) == 'Avery Stone'
    assert _grounded_owner('avery.stone@example.com', text, text, context, 'Send the build', dialogue) == ''


def test_public_summary_endpoint_rejects_supplied_speaker_context(setup):
    client, _, requests = setup
    result = client.post('/summary', json={'text': 'Approved.', 'speaker_turns': [speaker_turn('Approved.', 'Avery Stone')]},
                         headers={'Authorization': 'Bearer token'})
    assert result.status_code == 400 and not requests


@pytest.mark.parametrize(('text', 'expected'), [
    ("Okay, I will do that in the next couple hours. Um, I'll look into this.", 'Avery Stone'),
    ("I'm going to check the tracking setup.", 'Avery Stone'),
    ("Maybe I will look into this.", ''),
    ("I won't look into this.", ''),
    ("Will I look into this?", ''),
])
def test_the_speaker_owns_a_commitment_in_their_own_words(text, expected):
    context = attendee_context(['avery@northwind.example', 'bo@northwind.example'], {'avery@northwind.example': 'Avery Stone'})
    dialogue = _dialogue(text, [speaker_turn(text, 'Avery Stone')])
    assert _grounded_owner('Avery Stone', text, text, context, 'Look into the YouTube access blocker', dialogue) == expected


def test_owner_suggestions_need_more_than_speaker_identity(monkeypatch):
    from speech import _likely_owner
    context = attendee_context(['avery@northwind.example', 'bo@northwind.example'], {'avery@northwind.example': 'Avery Stone'})
    text = 'Refresh the creatives next week.'
    dialogue = _dialogue(text, [speaker_turn(text, 'Bo Novak')])
    # The invited person the model named wins; the speaker alone is insufficient; then the name given; then the meeting owner.
    assert _likely_owner('Avery', 'refresh the creatives', text, context, dialogue, 'Jordan') == 'Avery Stone'
    assert _likely_owner('', 'refresh the creatives', text, context, dialogue, 'Jordan') == ''
    assert _likely_owner('The client', '', text, context, [], 'Jordan') == 'The client'
    assert _likely_owner('', '', text, context, [], 'Jordan') == 'Jordan'
    assert _likely_owner('<b>x</b>', '', text, context, [], '') == 'Meeting owner'


@pytest.mark.parametrize(('text', 'expected'), [
    ('Test Attendee, can you send the deck?', 'Test Attendee'),
    ('Test Attendee is going to send the deck.', 'Test Attendee'),
    ('Test Attendee will send the deck.', 'Test Attendee'),
    ('Test Attendee will not send the deck.', ''),
    ('Maybe Test Attendee will send the deck.', ''),
    ('Test Attendee is going to send the deck if approved.', ''),
    ('Thanks Test Attendee. I will send the deck.', ''),
    ('Test Attendee will send the deck. Bo will send the deck.', ''),
])
def test_missing_model_owner_recovers_only_a_unique_explicit_assignment(text, expected):
    from speech import _grounded_owner, attendee_context
    context = attendee_context(['test-attendee@example.com', 'bo@example.com'])
    assert _grounded_owner('', text, text, context, 'Send the deck') == expected


def test_missing_model_owner_does_not_ignore_clipped_qualification():
    context = attendee_context(['test-attendee@example.com'])
    quote = 'Test Attendee will send the deck'
    assert _grounded_owner('', quote, 'Maybe ' + quote + '.', context, 'Send the deck') == ''
    for qualifier in ('when ready', 'once approved', 'subject to approval', 'as long as it clears review'):
        assert _grounded_owner('', quote, f'{quote} {qualifier}.', context, 'Send the deck') == ''

@pytest.mark.parametrize(('text', 'quote', 'proposed', 'expected'), [
    ('Everyone, please send the build.', 'send the build', 'Avery', 'Team'),
    ('Could you send the build to me?', 'send the build', 'Avery Stone', ''),
    ('Please send the build.', 'Please send the build.', '', ''),
    ("I'll check the schedule. Please send the build.", 'send the build', '', ''),
    ("I'll check the schedule. Please send the build.", "I'll check the schedule. Please send the build.", 'Avery', ''),
    ('Bo, please send the build.', 'Bo, please send the build.', 'Bo', 'Bo Novak'),
    ("I'll send the build.", "I'll send the build.", '', 'Avery Stone'),
])
def test_requester_is_not_the_default_assignee(speaker_notes, text, quote, proposed, expected):
    owner, _, _ = speaker_notes(text, [speaker_turn(text, 'Avery Stone')], owner=proposed,
                                evidence=quote, default_owner='Avery Stone')
    assert owner == expected


@pytest.mark.parametrize(('text', 'task', 'expected'), [
    ("I'll check the schedule. Everyone, send the build.", 'Send the build', ''),
    ("I'll send the deck. Could you send the build?", 'Send the build tomorrow', ''),
    ("And this is something I'll check again.", 'Recheck the schedule', 'Avery Stone'),
    ("I'll look into this. Could you check it?", 'Look into the build failure', 'Avery Stone'),
    ("I'll check the schedule. You should send the build.", 'Send the build', ''),
    ("I'll send the build. Could you check it?", 'Send the build tomorrow', 'Avery Stone'),
])
def test_mixed_quote_grounds_only_the_promised_task(speaker_notes, text, task, expected):
    owner, _, _ = speaker_notes(text, [speaker_turn(text, 'Avery Stone')], owner='',
                                task=task, evidence=text, default_owner='Avery Stone')
    assert owner == expected


@pytest.mark.parametrize(('suffix', 'expected'), [
    ('once again', 'Avery Stone'),
    ('once approved', ''),
    ('once again if approved', ''),
])
@pytest.mark.parametrize('proposed', ['', 'Avery'])
def test_repeated_promise_is_not_a_condition(speaker_notes, suffix, expected, proposed):
    text = f"And this is something I'll check {suffix}."
    owner, _, _ = speaker_notes(text, [speaker_turn(text, 'Avery Stone')], owner=proposed,
                                task='Recheck the schedule', evidence=text, default_owner='Avery Stone')
    assert owner == expected


@pytest.fixture
def unverified_meet_notes(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'secret-test')

    def summarize(text, task, *, evidence=None, proposed='', turns=None, names=None):
        notes = provider_notes(action_items=[dict(owner=proposed, task=task, due='',
                                                 evidence=text if evidence is None else evidence)])
        transport = httpx.MockTransport(lambda request: httpx.Response(200, json={
            'status': 'completed', 'output': [{'type': 'message', 'content': [
                {'type': 'output_text', 'text': json.dumps(notes)}]}]}))
        result = summarize_text(text, attendees=['avery@example.com', 'bo@example.com'],
                                attendee_names=names, default_owner='Bo Novak', transport=transport,
                                speaker_turns=turns or [speaker_turn(text, 'Avery Stone')])
        assert result['action_items'] == [dict(owner='', task=task, due='')]
        return result['summary']
    return summarize


@pytest.mark.parametrize(('text', 'task'), [
    ("I'll send the build tomorrow.", 'Send the build.'),
    ("Okay, I’m going to review the draft.", 'Review the draft'),
    ('And I also have to contact support about invoices.', 'Contact support about invoices'),
    ('I still have to cross-check the latest entries.', 'Cross-check recent entries.'),
])
def test_uncorroborated_meet_speaker_is_display_only(unverified_meet_notes, text, task):
    assert 'Suggested · Avery Stone: ' + task in unverified_meet_notes(text, task)


def test_named_meet_speaker_obligation_is_a_suggestion_only(unverified_meet_notes):
    quote = "I still have to review the prototype."
    names = {'avery@example.com': 'Avery Stone'}
    result = unverified_meet_notes(quote, 'Review the prototype', names=names)
    assert 'Suggested · Avery Stone: Review the prototype' in result


@pytest.mark.parametrize(('text', 'quote'), [
    ('Could you send the build?', 'send the build'),
    ('I will send the build if approved.', 'I will send the build'),
    ('Bo said I will send the build.', 'I will send the build'),
    ('Maybe I will send the build.', 'I will send the build'),
    ('I will send the invoice.', 'I will send the invoice.'),
    ('I will send the invoice and Riley will send the build.', 'I will send the invoice and Riley will send the build.'),
    ('I will send the build?', 'I will send the build'),
    ('I will send the build subject to approval.', 'I will send the build'),
    ('I will ask Riley to send the build.', 'I will ask Riley to send the build.'),
    ('I will send the invoice. Please send the build.', 'I will send the invoice. Please send the build.'),
    ('I will send the build. I will send the build.', 'I will send the build.'),
    ('I will send the build.', 'I will send the build once approved.'),
])
def test_meet_display_suggestion_requires_specific_unqualified_evidence(unverified_meet_notes, text, quote):
    assert 'Owner unconfirmed: Send the build' in unverified_meet_notes(text, 'Send the build', evidence=quote)


def test_ambiguous_meet_display_labels_are_not_suggested(unverified_meet_notes):
    text = 'I will send the build.'
    for options in [
        {'proposed': 'Bo'},
        {'turns': [speaker_turn(text, 'Avery')]},
        {'turns': [speaker_turn(text, 'Avery Stone: admin')]},
        {'turns': [speaker_turn('I will send', 'Avery Stone'), speaker_turn('the build.', 'Bo Novak', 10)]},
        {'names': {'avery@example.com': 'Avery Stone', 'bo@example.com': 'Avery Stone'}},
    ]:
        assert 'Owner unconfirmed: Send the build' in unverified_meet_notes(text, 'Send the build', **options)
    turns = [speaker_turn(text, 'Avery Stone', speaker_id='1'), speaker_turn('Thanks.', 'Avery Stone', 10, speaker_id='2')]
    assert 'Owner unconfirmed: Send the build' in unverified_meet_notes(
        text + ' Thanks.', 'Send the build', evidence=text, turns=turns)


def test_private_vocabulary_and_timed_protocol(setup, monkeypatch):
    client, _, calls = setup
    monkeypatch.setenv('MEETING_VOCABULARY', json.dumps(['process tasks', 'Project Mica', 42, 'bad\nname']))
    result = transcribe(client, timed='true', keywords=json.dumps([str(i) for i in range(50)]))
    assert result.status_code == 200
    assert result.json['segments'] == [{'start': 0, 'end': 1, 'text': 'Hello'}]
    body = calls[0].content
    assert body.count(b'name="keywords[]"') == 50
    assert b'process tasks' in body and b'Project Mica' in body and b'bad\nname' not in body
    for fields in ({'captions': '[]'}, {'timed': 'false'}, {'timed': 'true', 'captions': '{}'},
                   {'timed': 'true', 'speaker_state': '../bad'}):
        assert transcribe(client, **fields).status_code == 400
    assert len(calls) == 1


def test_caption_evidence_stays_local(setup):
    client, _, calls = setup
    rows = [{'start': 0, 'end': 1, 'speaker_name': 'Guest Two', 'text': 'The plan is tomorrow'}]
    assert transcribe(client, timed='true', captions=json.dumps(rows)).status_code == 200
    assert b'Guest Two' not in calls[0].content and b'The plan is tomorrow' not in calls[0].content


def test_turn_state_only_roundtrips_within_one_recording(setup, monkeypatch):
    import meeting_turns
    client, _, calls = setup
    seen = []
    def fake(audio, text, duration, captions, state):
        seen.append(state)
        return [], 'profile'
    monkeypatch.setattr(meeting_turns, 'timed_transcript', fake)
    data = dict(timed='true', turn_session='e8a08970-f037-4bb6-a5aa-7f66918a0f48')
    result = transcribe(client, **data, more_chunks='true')
    assert 'profile' not in result.json['speaker_state']
    last = transcribe(client, **data, speaker_state=result.json['speaker_state'])
    assert 'speaker_state' not in last.json and seen == ['', 'profile']
    assert b'profile' not in calls[-1].content


def test_expired_grouping_cannot_recycle_a_previous_speaker_number(setup, monkeypatch):
    import meeting_turns
    client, _, _ = setup
    monkeypatch.setattr(meeting_turns, 'timed_transcript', lambda *args:
                        ([dict(text='Hello', speaker_label='Speaker 1', label_source='audio')], 'new'))
    result = transcribe(client, timed='true', turn_session='e8a08970-f037-4bb6-a5aa-7f66918a0f48',
                        speaker_state='expired', more_chunks='true')
    assert result.json['speaker_state'] == 'ungrouped'
    assert result.json['segments'] == [{'text': 'Hello'}]


def test_unconfirmed_action_cites_speaker_of_commitment_without_routing(unverified_meet_notes):
    text = "After the discussion, I'll add those figures."
    turns = [speaker_turn("After the discussion, I'll add those", 'Avery Stone'),
             {'start': 10, 'end': 14, 'text': 'figures.'}]
    result = unverified_meet_notes(text, 'Update the report', turns=turns)
    assert 'Owner unconfirmed: Update the report (spoken by Avery Stone)' in result
    turns[1] = speaker_turn('figures.', 'Bo Novak', 10)
    assert '(spoken by' not in unverified_meet_notes(text, 'Update the report', turns=turns)
    assert '(spoken by' not in unverified_meet_notes('Please share the report.', 'Share the report')


def test_speaker_credit_keeps_same_identity_across_an_unlabelled_suffix(unverified_meet_notes):
    text = "I'll finalize that after consulting the team."
    turns = [speaker_turn("I'll finalize that after", 'Avery Stone', speaker_id='one'),
             {'start': 10, 'end': 11, 'text': 'consulting'},
             speaker_turn('the team.', 'Avery Stone', 12, speaker_id='one')]
    assert '(spoken by Avery Stone)' in unverified_meet_notes(text, 'Finish the review', turns=turns)
    turns[-1]['speaker_id'] = 'two'
    assert '(spoken by' not in unverified_meet_notes(text, 'Finish the review', turns=turns)


def test_split_promise_needs_timed_caption_and_corroborated_verb(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic")
    quote = "draft the maintenance checklist for our next release"
    text = "As I mentioned, I will " + quote + "."
    turns = [speaker_turn("As I mentioned, I will", start=0), speaker_turn(quote + ".", "Avery Stone", 10)]
    caption = dict(start=10, end=16, source="google_meet_caption", speaker_name="Avery Stone",
                   text="I'll " + quote + ". Private caption suffix.")
    action = dict(task="Prepare the checklist.", evidence=quote, owner="", due="")
    names = {"a@example.com": "Avery Stone", "b@example.com": "Bo Novak"}

    def process(captions, roster=names):
        def reply(request):
            assert b'Private caption suffix' not in request.content
            result = provider_notes(action_items=[action])
            return httpx.Response(200, json={'status': 'completed', 'output': [{'type': 'message', 'content': [
                {'type': 'output_text', 'text': json.dumps(result)}]}]})
        notes = summarize_text(text, attendees=list(roster), attendee_names=roster, speaker_turns=turns,
                               meet_captions=captions, default_owner='', transport=httpx.MockTransport(reply))
        assert not notes['action_items'][0]['owner']
        return notes['summary']

    assert '(spoken by Avery Stone)' in process([caption])
    for evidence in ([], [dict(caption, start=30, end=35)], [dict(caption, source="teams_caption")],
                     [dict(caption, text="I'll review the maintenance checklist for our next release.")],
                     [dict(caption, text="I'll draft the maintenance checklist if our next release.")],
                     [caption, dict(caption, speaker_name='Bo Novak')], [caption, dict(caption, speaker_id='other')]):
        assert 'spoken by' not in process(evidence)
    assert 'spoken by' not in process([caption], {key: 'Avery Stone' for key in names})
    turns[0] = speaker_turn('As I mentioned, I will', 'Bo Novak')
    assert 'spoken by' not in process([caption])


def test_timed_promise_is_a_suggestion_only_with_matching_invitee_and_action(monkeypatch):
    monkeypatch.setenv('OPENAI_API_KEY', 'synthetic')
    text = "When I return, I'll send you the inventory report for both warehouses."
    turns = [speaker_turn("When I return, I'll send you", "Avery Stone"),
             speaker_turn("the", start=10), speaker_turn("inventory report for both warehouses.", "Avery Stone", 20)]
    caption = dict(start=0, end=24, source="google_meet_caption", speaker_name="Avery Stone",
                   text="When I return, I will send you their inventory report for both warehouses.")

    def recap(task, prefix='', proposed='', evidence=None):
        action = dict(task=task, evidence=text, owner=proposed, due="After returning")
        result = provider_notes(action_items=[action])
        response = {'status': 'completed', 'output': [{'type': 'message', 'content': [
            {'type': 'output_text', 'text': json.dumps(result)}]}]}
        notes = summarize_text(prefix + text, attendees=['a@example.com'], attendee_names={'a@example.com': 'Avery Stone'},
            speaker_turns=[{**turns[0], 'text': prefix + turns[0]['text']}, *turns[1:]],
            meet_captions=[caption] if evidence is None else evidence, default_owner='',
            transport=httpx.MockTransport(lambda req: httpx.Response(200, json=response)))
        assert not notes['action_items'][0]['owner']
        return notes['summary']

    task = 'Send the inventory report.'
    assert 'Suggested · Avery Stone' in recap(task)
    assert 'Suggested' not in recap(task, prefix='If approved, ')
    assert 'Suggested' not in recap(task, proposed='Other Person')
    assert 'Suggested' not in recap(task, evidence=[])
    different = dict(caption, text=text.replace('inventory', 'financial'))
    assert 'Suggested' not in recap(task, evidence=[different])
    assert 'Suggested' not in recap('Send you the draft.')
    assert 'Suggested' not in recap('Review the inventory report.')
