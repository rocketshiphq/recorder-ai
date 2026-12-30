import json
from types import SimpleNamespace
import pytest

from app import create_app
from calendar_runtime import delivery_note_id, capture_meet_video
from meeting_playback import digest
from test_app import FakeStore


@pytest.fixture
def meeting(monkeypatch):
    import meeting_playback as playback
    import meeting_clips
    import calendar_runtime

    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "demo-reel")
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "host@example.com,guest@example.com,other@example.com")
    monkeypatch.setenv("BOT_BUCKET", "test-media")
    monkeypatch.setattr(
        calendar_runtime, "video_approved", lambda owner, config, event: config.get("enabled")
    )

    def verify(uid):
        return dict(
            sub=uid,
            email=uid + "@example.com",
            email_verified=uid != "unverified",
            iss="https://securetoken.google.com/demo-reel",
            aud="demo-reel",
        )

    store = FakeStore()
    event = dict(
        execution_id="exec", id="past", ical_uid="series", desktop_occurrence_start="2026-06-01T08:00:00Z"
    )
    future = dict(id="future", status="scheduled")
    key = "calendar/" + digest("host@example.com")
    store.cas(
        key, dict(events={"past": event, "future": future}, config=dict(enabled=True, owner_uid="host")), 0
    )
    record = dict(
        event_id="past",
        execution_id="exec",
        owner_id="host",
        owner_email="host@example.com",
        output_prefix="reel-meetings/bot/" + digest("host") + "/exec/",
        output_bucket="test-media",
        artifacts={"recording.mp4": True},
        video_generation=123,
    )
    store.cas("executions/exec", record, 0)
    blob = SimpleNamespace(
        generation=123,
        reload=lambda **kw: None,
        download_as_bytes=lambda **kw: json.dumps(
            dict(
                segments=[dict(start=0, end=2, text="A B", speaker_id="private")],
                word_starts=[[0, 1.2]],
                silences=[],
            )
        ).encode(),
    )
    monkeypatch.setattr(
        playback.storage,
        "Client",
        lambda: SimpleNamespace(bucket=lambda name: SimpleNamespace(blob=lambda name: blob)),
    )
    monkeypatch.setattr(
        meeting_clips, "signed_media_url", lambda blob, kind: "https://storage.googleapis.com/test"
    )
    client = create_app(auth_verifier=verify, store=store).test_client()

    def call(path="meetings/past/playback", who="host", **data):
        return client.open(
            "/calendar/" + path,
            method="POST" if data else "GET",
            json=data or None,
            headers={"Authorization": "Bearer " + who} if who else {},
        )

    return call, store, key, blob, delivery_note_id(event, record)


def test_named_access_revocation_and_private_bookmarks(meeting):
    call, store, key, blob, note = meeting
    assert call(who=None).status_code == 401
    assert call(who="guest").status_code == 404
    owner = call("notes/" + note + "/playback").json["playback"]
    assert owner["segments"][0]["words"][1]["start"] == 1.2
    assert "speaker_id" not in owner["segments"][0]
    path = "shared/" + owner["share_id"]
    shared = path + "/playback"
    assert call(shared, "guest").status_code == 404
    assert call(action="share", email="Guest@example.com").json["playback"]["shares"] == ["guest@example.com"]
    assert call(shared, "other").status_code == 404
    assert call(shared, "guest", action="share", email="other@example.com").status_code == 403
    assert call(action="bookmark", at_ms=2).json["playback"]["bookmarks"]
    guest = call(shared, "guest", action="comment", at_ms=5, text="Check timing").json["playback"]
    assert not guest["bookmarks"] and "shares" not in guest and not guest["can_share"]
    assert call().json["playback"]["comments"][0]["text"] == "Check timing"
    assert call(action="delete_comment", id=guest["comments"][0]["id"]).json["playback"]["comments"] == []
    media = path + "/artifacts/video"
    assert call(media, "guest").json["expires_in"] == 300
    assert call(media, "guest").headers["Cache-Control"] == "no-store"
    blob.generation = 124
    assert call(media, "guest").status_code == 404
    blob.generation = 123
    assert call(action="revoke", email="guest@example.com").status_code == 200
    assert call(media, "guest").status_code == call(shared, "guest").status_code == 404


def test_viewer_cannot_moderate_or_reuse_stale_link(meeting):
    call, store, key, blob, note = meeting
    sid = call(action="share", email="guest@example.com").json["playback"]["share_id"]
    path = "shared/" + sid + "/playback"
    entry = call(action="comment", text="host", at_ms=400).json["playback"]["comments"][0]
    assert call(path, "guest", action="delete_comment", id=entry["id"]).status_code == 404
    assert call(action="bookmark", at_ms=-1).status_code == 400
    assert call(action="comment", at_ms=1, text=" ").status_code == 400
    state, gen = store.load(key)
    state["events"].pop("past")
    store.cas(key, state, gen)
    assert call(path, "guest").status_code == 404


def test_audio_only_is_per_event_and_cannot_expand_consent(meeting):
    call, store, key, _, _ = meeting
    path = "meetings/future/video-preference"
    assert call(path, enabled=False).json == {"enabled": False}
    state, gen = store.load(key)
    assert not capture_meet_video(store, "host@example.com", state["config"], state["events"]["future"])
    assert call(path, enabled=True).json == {"enabled": True}
    assert call(path, enabled="true").status_code == 400
    state, gen = store.load(key)
    state["config"]["enabled"] = False
    store.cas(key, state, gen)
    assert call(path, enabled=True).status_code == 403
    assert call("meetings/past/video-preference", enabled=False).status_code == 409


def test_measured_quiet_does_not_change_audio():
    from cloud_processing import quiet_intervals

    quiet = b"\0\0" * 32000
    audio = b"\x80\0" * 16000 + quiet + b"\xff\x7f" * 16000
    assert quiet_intervals(audio, 300) == [{"start": 301, "end": 303}]
    assert quiet_intervals(quiet[:16000], 0) == []


def test_word_times_follow_live_revisions_without_exporting_them_to_notes():
    from speaker_alignment import _caption_led_parts

    turns = [
        dict(
            start=0,
            end=2,
            word_starts=[0, 1],
            speaker_name="Test",
            text="First line",
            source="google_meet_caption",
        ),
        dict(
            start=2,
            end=4,
            word_starts=[2, 3.5],
            speaker_name="Test",
            text="Next line",
            source="google_meet_caption",
        ),
    ]
    assert _caption_led_parts(turns)[0]["word_starts"] == [0, 1, 2, 3.5]


def test_late_caption_revision_keeps_next_speaker_seekable():
    from speaker_alignment import _caption_led_parts

    parts = _caption_led_parts([
        dict(start=1, end=4, speaker_name="First", text="Send the slide", source="google_meet_caption"),
        dict(start=2, end=3, speaker_name="Second", text="Yes", source="google_meet_caption"),
    ])
    assert [(part["start"], part["end"]) for part in parts] == [(1, 2), (2, 3)]


def test_private_corrections_keep_original_timing_and_captured_speaker_groups(meeting):
    call, store, _, blob, note = meeting
    turns = [
        dict(start=0, end=1, text="Hello", speaker_name="Lee", speaker_id="a", caption_alternative="Hi"),
        dict(start=1, end=2, text="World", speaker_name="Lee", speaker_id="b"),
        dict(start=2, end=3, text="Thanks", speaker_name="Lee", speaker_id="a"),
        dict(start=3, end=4, text="Bye"),
    ]
    blob.download_as_bytes = lambda **kw: json.dumps(dict(segments=turns, word_starts=[[0.2]])).encode()
    base = call(action="share", email="guest@example.com").json["playback"]
    shared = "shared/" + base["share_id"] + "/playback"
    original = base["segments"]
    assert original[0]["speaker_turn_count"] == 2
    assert "speaker_id" not in original[0] and original[0]["caption_alternative"] == "Hi"
    edit = dict(action="correct_turn", revision=base["revision"], index=0, text="Hi there", speaker_name="Taylor", all_turns=True)
    assert call(shared, "guest", **edit).status_code == 403
    state = call(**edit).json["playback"]
    assert state["segments"] == original
    assert state["edits"] == {"0": {"text": "Hi there", "speaker_name": "Taylor"}, "2": {"speaker_name": "Taylor"}}
    assert call("notes/" + note + "/playback").json["playback"] == state
    assert call(**edit).status_code == 409
    guest = call(shared, "guest").json["playback"]
    assert guest["segments"][0] == dict(start=0, end=1, text="Hello", speaker_name="Lee", words=[dict(text="Hello", start=.2, end=1)])
    assert not {"revision", "edits", "private_recap", "original_actions"} & guest.keys()
    assert state["shares"] == ["guest@example.com"]
    for invalid in [dict(index=True), dict(index=4), dict(index=3), dict(speaker_name="<script>"),
                    dict(text=" "), dict(text="a" * 50001), dict(all_turns="yes"), dict(speaker_id="a"),
                    dict(speaker_source="google_meet_caption"), dict(shares=["other@example.com"])]:
        assert call(**{**edit, **invalid, "revision": state["revision"]}).status_code == 400
    assert call(action="revoke", email="guest@example.com").status_code == 200
    assert call(shared, "guest", **edit).status_code == 404
    reset = call(action="reset_transcript", revision=state["revision"]).json["playback"]
    assert reset["edits"] == {} and reset["segments"] == original
    turns[0]["text"] = "Different"
    assert call(**{**edit, "revision": reset["revision"]}).status_code == 409


def test_regeneration_uses_corrected_text_without_promoting_edits_or_changing_delivery(meeting, monkeypatch):
    import speech

    call, store, _, blob, _ = meeting
    record, gen = store.load("executions/exec")
    record.update(attendees=["avery@example.com"], attendee_names={"avery@example.com": "Avery Stone"})
    store.cas("executions/exec", record, gen)
    turns = [
        dict(start=0, end=3, text="Please share.", speaker_name="Speaker 1", speaker_source="audio"),
        dict(start=3, end=6, text="Yes.", speaker_name="Speaker 1", speaker_source="audio"),
        dict(start=6, end=10, text="I will send the slides.", speaker_name="Avery Stone",
             speaker_source="google_meet_caption", speaker_match="caption_text_match"),
    ]
    blob.download_as_bytes = lambda **kw: json.dumps(dict(segments=turns, word_starts=[[], [], [6.1, 6.5, 7, 8, 9]])).encode()
    quote = "I will share the build."
    initial = call().json["playback"]
    state = call(action="correct_turn", revision=initial["revision"], index=0, text=quote,
                 speaker_name="Avery Stone", all_turns=True).json["playback"]
    assert state["edits"]["1"] == {"speaker_name": "Avery Stone"}
    requests = []

    def provider(path, **kwargs):
        requests.append(json.loads(kwargs["json"]["input"]))
        notes = dict(title="Planning", summary="The build will be shared.", key_points=[], decisions=[],
                     open_questions=[], has_meeting_content=True, action_items=[
                         dict(owner="Avery", task="share the build", due="", evidence=quote),
                         dict(owner="Avery", task="send the slides", due="", evidence=turns[2]["text"]),
                         dict(owner="", task="Missing evidence", due="", evidence="Made up"),
                     ])
        return {"status": "completed", "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(notes)}]}]}

    monkeypatch.setattr(speech, "_provider_call", provider)
    result = call(action="regenerate_recap", revision=state["revision"]).json["playback"]
    assert requests[0]["dialogue"][0] == {"text": quote, "private_label": "Avery Stone", "speaker_name": None}
    assert requests[0]["dialogue"][2]["speaker_match"] == "caption_text_match"
    recap = result["private_recap"]
    assert "Owner unconfirmed: share the build" in recap["summary"]
    assert "Avery Stone: send the slides" in recap["summary"]
    assert recap["action_items"] == [
        dict(task="share the build", evidence=quote, start=0, exact=False),
        dict(task="send the slides", evidence=turns[2]["text"], start=6.1, exact=True),
    ]
    assert call().json["playback"]["private_recap"] == recap
    assert store.load("executions/exec")[0] == record
    assert all(key.startswith(("calendar/", "executions/", "playback-edits/")) for key in store.data)
    assert call(action="correct_turn", revision=result["revision"], index=1, text="Okay.").json["playback"]["private_recap"] is None


def test_private_recap_rechecks_speech_authorization_and_calendar_binding(meeting, monkeypatch):
    import app
    import meeting_playback

    call, store, key, _, _ = meeting
    revision = call().json["playback"]["revision"]
    allowed = app.allowed_claims
    monkeypatch.setattr(app, "allowed_claims", lambda claims, speech=False: not speech and allowed(claims))
    assert not call().json["playback"]["can_regenerate"]
    assert call(action="regenerate_recap", revision=revision).status_code == 403
    monkeypatch.setattr(app, "allowed_claims", allowed)

    def revoke(*args):
        state, gen = store.load(key)
        del state["events"]["past"]
        store.cas(key, state, gen)
        return {"summary": "Replaced", "action_items": []}

    monkeypatch.setattr(meeting_playback, "private_recap", revoke)
    assert call(action="regenerate_recap", revision=revision).status_code == 404
    assert not any(key.startswith("playback-edits/") for key in store.data)


def test_action_links_require_unique_evidence_and_prefer_measured_word_times():
    from meeting_playback import linked_actions

    turns = [dict(text="Yes. I can help.", start=2, words=[dict(start=t) for t in [2, 2.5, 2.7, 3]]),
             dict(text="Yes.", start=7)]
    notes = dict(action_items=[dict(task="Help")] * 4, action_evidence=["Yes.", "I can help.", "Missing", "help. Yes."])
    assert linked_actions(notes, turns) == [dict(task="Help", start=2.5, exact=True, evidence="I can help.")]


@pytest.mark.parametrize("text", ["Everyone, send the build.", "We'll send the build.", "The team will send the build."])
def test_group_tasks_never_fall_back_to_the_meeting_owner(text):
    from speech import _likely_owner, attendee_context

    context = attendee_context(["host@example.com"])
    for proposed in ("", "Host"):
        assert _likely_owner(proposed, "send the build", text, context, [], "Host") == ""


def test_summary_evidence_is_opt_in_and_never_creates_a_default_assignee(meeting, monkeypatch):
    import speech

    def provider(path, **kwargs):
        notes = dict(title="Planning", summary="Testing", key_points=[], decisions=[], open_questions=[],
                     has_meeting_content=True, action_items=[
                         dict(owner="", task="Review build", due="", evidence="Will review."),
                         dict(owner="", task="Repeated", due="", evidence="Yes."),
                         dict(owner="", task="Fabricated", due="", evidence="No."),
                     ])
        return {"status": "completed", "output": [{"type": "message", "content": [{"type": "output_text", "text": json.dumps(notes)}]}]}

    monkeypatch.setattr(speech, "_provider_call", provider)
    client = create_app(auth_verifier=lambda _: dict(sub="host", email="host@example.com", email_verified=True,
                        iss="https://securetoken.google.com/demo-reel", aud="demo-reel"), store=meeting[1]).test_client()

    def post(**fields):
        payload = dict(text="Yes. Will   review. Yes.", **fields)
        return client.post("/summary", json=payload, headers={"Authorization": "Bearer host"})

    assert post(include_evidence=1).status_code == 400
    assert post(include_evidence=True, speaker_turns=[]).status_code == 400
    ordinary = post().json
    assert "action_evidence" not in ordinary and "evidence" not in ordinary["action_items"][0]
    opted_in = post(include_evidence=True).json
    assert [item["evidence"] for item in opted_in["action_items"]] == ["Will review.", "", ""]
    assert not any(item["owner"] for item in opted_in["action_items"])
