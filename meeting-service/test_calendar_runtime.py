import base64
import hashlib
import json
import uuid
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from app import create_app
from test_app import FakeStore
from calendar_runtime import NOTES_LOCATION, BotDispatcher as RealBotDispatcher


def available_calendars():
    return [{"id": "work@example.com", "primary": True, "summary": "Work"}, {"id": "shared", "summary": "Shared"}]


@pytest.fixture
def setup(monkeypatch, tmp_path):
    import calendar_runtime as runtime
    claims = {"sub": "owner-uid", "email": "owner@example.com", "email_verified": True,
              "iss": "https://securetoken.google.com/demo-reel", "aud": "demo-reel"}
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "demo-reel")
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "owner@example.com,other@example.com")
    monkeypatch.setenv("BOT_JOB_NAME", "projects/test/locations/us-central1/jobs/bot")
    monkeypatch.setenv("BOT_BUCKET", "private-test-bucket")
    monkeypatch.setenv("CALENDAR_TASK_QUEUE", "projects/test/locations/us-central1/queues/start")
    credentials = tmp_path / "credentials.json"
    credentials.write_text("{}")
    monkeypatch.setenv("GOOGLE_CALENDAR_CREDENTIALS", str(credentials))
    calls, tasks = [], []
    now = datetime.now(UTC)
    event = {"id": "calendar-event", "summary": "QA meeting", "organizer": {"email": claims["email"]},
             "start": {"dateTime": (now - timedelta(seconds=1)).isoformat()},
             "end": {"dateTime": (now + timedelta(minutes=30)).isoformat()},
             "hangoutLink": "https://meet.google.com/abc-defg-hij"}

    class Calendar:
        list_calendars = staticmethod(available_calendars)

        def list_events(self, *args):
            return [event]

    class Scheduler:
        def schedule(self, *args):
            tasks.append(args)
            return "task"

    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: lambda *args: Calendar())
    monkeypatch.setattr(runtime, "CloudTasks", Scheduler)
    monkeypatch.setattr(runtime, "BotDispatcher", lambda store: lambda owner, event: calls.append((owner, event)) or "requesting_entry")
    store = FakeStore()
    client = create_app(auth_verifier=lambda _: dict(claims), store=store).test_client()
    return client, store, claims, calls, tasks


def post(client, path, body):
    return client.post(path, json=body, headers={"Authorization": "Bearer firebase"})


def test_explicit_connect_and_private_event_projection(setup):
    client, store, claims, calls, tasks = setup
    assert client.get("/calendar/settings").status_code == 401
    response = post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    assert response.status_code == 200
    assert len(tasks) == 1 and calls == []
    assert response.json["config"]["consent_mode"] == "ask"
    assert "join_url" not in json.dumps(response.json) and "abc-defg-hij" not in json.dumps(response.json)
    assert response.headers["Cache-Control"] == "no-store"
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    assert store.load(key)[0]["identity"]["owner_uid"] == claims["sub"]


def test_calendar_picker_reads_metadata_before_confirmation_and_events_only_after_save(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    key = "calendar/" + runtime.digest(claims["email"])
    reads = []

    class Calendar:
        def list_calendars(self):
            reads.append("metadata")
            return [
                {"id": claims["email"], "primary": True, "summary": "Work", "description": "private"},
                {"id": "team", "summaryOverride": "Team calendar", "private": "omit"},
            ]

        def list_events(self, calendar_id, *_):
            assert store.load(key)[0]["config"]["calendar_ids"] == ["team"]
            reads.append(calendar_id)
            return []

    def factory(owner, _):
        assert owner == claims["email"]
        return Calendar()

    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: factory)
    auth = {"Authorization": "Bearer firebase"}
    assert client.get("/calendar/sources").status_code == 401
    assert client.get("/calendar/settings", headers=auth).json["config"] is None
    result = client.get("/calendar/sources", headers=auth)
    assert result.headers["Cache-Control"] == "no-store"
    assert result.json["sources"] == [{"id": "primary", "title": "Work", "primary": True},
                                      {"id": "team", "title": "Team calendar", "primary": False}]
    assert reads == ["metadata"] and store.load(key) == (None, 0)
    assert post(client, "/calendar/connect", {"calendar_ids": ["forged"]}).status_code == 400
    assert store.load(key) == (None, 0)
    result = post(client, "/calendar/connect", {"calendar_ids": ["team"]})
    assert result.status_code == 200
    assert reads == ["metadata", "metadata", "metadata", "team"]
    assert post(client, "/calendar/sync", {}).status_code == 200
    assert reads[-2:] == ["team", "team"]


def test_calendar_choices_stay_saved_when_initial_event_sync_is_unavailable(setup, monkeypatch):
    import calendar_runtime as runtime
    client, _, _, _, _ = setup

    def unavailable(*_):
        raise runtime.CalendarProviderError("unavailable")

    calendar = SimpleNamespace(list_calendars=available_calendars, list_events=unavailable)
    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: lambda *_: calendar)
    response = post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    assert response.status_code == 200
    assert response.json["config"]["calendar_ids"] == ["primary"]
    assert "saved" in response.json["sync_error"]
    assert post(client, "/calendar/sync", {}).status_code == 503


def test_standing_consent_rejects_a_stale_tab_even_when_scope_changes_back(setup):
    client, _, _, _, _ = setup
    first = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["config"]
    attestation = {"consent_mode": "approved", "participant_consent_attested": True}
    assert post(client, "/calendar/settings", attestation).status_code == 409
    changed = post(client, "/calendar/connect", {"calendar_ids": ["shared"]}).json["config"]
    expected = {**attestation, "scope_revision": first["scope_revision"]}
    assert post(client, "/calendar/settings", expected).status_code == 409
    restored = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["config"]
    assert changed["scope_revision"] != restored["scope_revision"] != first["scope_revision"]
    assert restored["consent_mode"] == "ask"
    assert post(client, "/calendar/settings", expected).status_code == 409
    result = post(client, "/calendar/settings", {**attestation, "scope_revision": restored["scope_revision"]})
    assert result.json["config"]["consent_mode"] == "approved"
    same = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["config"]
    assert same == result.json["config"]


def test_excluded_cloud_recap_requires_explicit_retry_after_selection_returns(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    connected = post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    event_id = connected.json["events"][0]["id"]
    owner_key = "calendar/" + runtime.digest(claims["email"])
    state, generation = store.load(owner_key)
    state["events"][event_id].update(status="completed", attempted=True, execution_id="saved")
    store.cas(owner_key, state, generation)
    store.cas("executions/saved", {"execution_id": "saved", "owner_id": claims["sub"], "status": "completed",
              "processing_status": "calendar_selection_required", "audio_generation": 1, "processing_step": 3,
              "artifacts": {"transcript.txt": True, "recording.mp4": True}}, 0)
    response = post(client, "/calendar/disconnect", {})
    old_capture = response.json["events"][0]
    assert old_capture["video_available"] and old_capture["transcript_available"]
    retry = f"/calendar/meetings/{event_id}/notion"
    assert post(client, retry, {}).status_code == 400
    post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    scheduled = []
    monkeypatch.setattr(runtime, "CloudTasks", lambda: SimpleNamespace(schedule_processing=scheduled.append))
    result = post(client, retry, {})
    assert result.json["status"] == "processing"
    assert scheduled == ["saved"]
    saved, _ = store.load("executions/saved")
    assert saved["processing_step"] == 3 and saved["artifacts"]["transcript.txt"]


def test_new_uid_cannot_read_previous_calendar_for_same_email(setup):
    client, _, claims, _, _ = setup
    assert post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).status_code == 200
    claims["sub"] = "replacement-account"
    response = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"})
    assert response.status_code == 400 and "events" not in response.json


def test_browser_request_requires_consent_and_duplicate_does_not_join_again(setup):
    client, _, claims, calls, _ = setup
    body = {"meeting_url": "https://meet.google.com/abc-defg-hij"}
    assert post(client, "/calendar/browser", body).status_code == 400
    body["participant_consent_attested"] = True
    first = post(client, "/calendar/browser", body)
    assert first.status_code == 200 and first.json["status"] == "requesting_entry"
    assert post(client, "/calendar/browser", body).json == first.json
    assert len(calls) == 1
    claims["email"], claims["sub"] = "other@example.com", "other-uid"
    assert post(client, "/calendar/browser", body).status_code == 200
    assert len(calls) == 2


def test_browser_bad_urls_and_standing_consent_rejected(setup):
    client, _, _, calls, _ = setup
    for url in ["https://meet.google.com.evil.test/abc-defg-hij", "https://secret@meet.google.com/abc-defg-hij",
                "http://meet.google.com/abc-defg-hij", "https://meet.google.com/other"]:
        assert post(client, "/calendar/browser", {"meeting_url": url, "participant_consent_attested": True}).status_code == 400
    post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    assert post(client, "/calendar/settings", {"consent_mode": "approved"}).status_code == 400
    assert calls == []


def test_uncertain_launch_cannot_start_second_browser_bot(setup, monkeypatch):
    import calendar_runtime as runtime
    client, _, _, calls, _ = setup
    def uncertain(owner, event):
        calls.append((owner, event))
        raise TimeoutError("response lost after job submission")
    monkeypatch.setattr(runtime, "BotDispatcher", lambda store: uncertain)
    body = {"meeting_url": "https://meet.google.com/abc-defg-hij", "participant_consent_attested": True}
    first = post(client, "/calendar/browser", body)
    assert first.status_code == 200 and first.json["status"] == "requesting_entry"
    assert post(client, "/calendar/browser", body).json == first.json
    assert len(calls) == 1


def test_artifact_and_notion_requests_never_cross_owner_boundaries(setup):
    client, store, claims, _, _ = setup
    first = post(client, "/calendar/browser", {"meeting_url": "https://meet.google.com/abc-defg-hij",
                                             "participant_consent_attested": True}).json
    path = "/calendar/meetings/" + first["id"]
    assert client.get(path + "/artifacts/audio").status_code == 401
    assert client.get(path + "/artifacts/video").status_code == 401
    execution = str(uuid.uuid4())
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    state, generation = store.load(key)
    state["events"][first["id"]]["execution_id"] = execution
    store.cas(key, state, generation)
    store.cas("executions/" + execution, {"owner_id": "different-owner", "artifacts": {"recording.mp4": True}}, 0)
    assert client.get(path + "/artifacts/audio", headers={"Authorization": "Bearer firebase"}).status_code == 400
    assert client.get(path + "/artifacts/video", headers={"Authorization": "Bearer firebase"}).status_code == 400
    assert post(client, path + "/notion", {}).status_code == 400


def test_internal_routes_reject_firebase_identity(setup):
    client, _, _, calls, _ = setup
    for path in ["/internal/calendar/due", "/internal/calendar/sync"]:
        assert post(client, path, {}).status_code == 403
    assert calls == []


def test_calendar_sync_reaches_every_connected_owner_and_wraps(setup, monkeypatch):
    import calendar_runtime as runtime
    from google.oauth2 import id_token

    client, store, _, dispatches, tasks = setup
    owners = sorted((f"owner-{i}@example.com" for i in range(30)), key=runtime.digest)
    disabled, failing, *healthy = owners
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", ",".join(owners))
    account = "scheduler@example.iam.gserviceaccount.com"
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", account)
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting-service.example.com")
    monkeypatch.setattr(id_token, "verify_oauth2_token",
                        lambda *args, **kwargs: {"email": account, "email_verified": True})
    monkeypatch.setattr(runtime, "reconcile_processing", lambda *args: (2, 1))
    store.prefix = "organization"
    for owner in owners:
        store.cas("calendar/" + runtime.digest(owner), {
            "identity": {"owner_email": owner, "owner_uid": owner + "-uid"},
            "config": {"enabled": owner != disabled, "calendar_ids": ["primary"], "consent_mode": "ask"},
        }, 0)

    def list_blobs(prefix, start_offset="", max_results=None, **kwargs):
        names = sorted(f"{store.prefix}/{key}.json" for key in store.data)
        return [SimpleNamespace(name=name) for name in names if name.startswith(prefix)
                and name >= start_offset][:max_results]

    attempts = []
    start = datetime.now(UTC) + timedelta(minutes=5)

    def calendar_for_owner(owner, _calendar_ids):
        attempts.append(owner)
        if owner == failing:
            raise RuntimeError("Calendar unavailable for this owner")
        return SimpleNamespace(list_events=lambda *args: [{
            "id": "meeting", "summary": "Planning", "organizer": {"email": owner},
            "start": {"dateTime": start.isoformat()},
            "end": {"dateTime": (start + timedelta(minutes=30)).isoformat()},
            "hangoutLink": "https://meet.google.com/abc-defg-hij",
        }])

    store.bucket = SimpleNamespace(list_blobs=list_blobs)
    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: calendar_for_owner)
    first = post(client, "/internal/calendar/sync", {})
    second = post(client, "/internal/calendar/sync", {})
    assert first.status_code == second.status_code == 200
    assert attempts == [failing, *healthy]
    assert first.json == {"synced": 23, "failed": 1, "processing_queued": 2, "processing_failed": 1}
    assert second.json == {"synced": 5, "failed": 0, "processing_queued": 2, "processing_failed": 1}
    assert {owner_hash for owner_hash, *_ in tasks} == {runtime.digest(owner) for owner in healthy}
    assert dispatches == []

    attempts.clear()
    third = post(client, "/internal/calendar/sync", {})
    assert third.json == first.json
    assert attempts == [failing, *healthy[:23]]


@pytest.mark.parametrize("stage", ["update", "wrap"])
@pytest.mark.parametrize("failure", ["throttle", "twice", "limited", "ambiguous", "competing", "forbidden", "persistent"])
def test_calendar_cursor_handles_retry_and_competing_writes(setup, monkeypatch, caplog, stage, failure):
    import calendar_runtime as runtime
    from google.api_core.exceptions import Forbidden, PreconditionFailed, ServiceUnavailable, TooManyRequests
    from google.oauth2 import id_token
    from requests.exceptions import ReadTimeout

    client, store, claims, _, _ = setup
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", "scheduler@example.iam.gserviceaccount.com")
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting-service.example.com")
    monkeypatch.setattr(id_token, "verify_oauth2_token", lambda *args, **kwargs: {
        "email": "scheduler@example.iam.gserviceaccount.com", "email_verified": True,
    })
    monkeypatch.setattr(runtime, "reconcile_processing", lambda *args: (0, 0))
    monkeypatch.setattr(runtime.time, "sleep", lambda _seconds: None)
    store.prefix = ""
    owner_key = "calendar/" + runtime.digest(claims["email"])
    store.bucket = SimpleNamespace(list_blobs=lambda **kwargs: [SimpleNamespace(name=owner_key + ".json")])
    store.cas(owner_key, {"identity": {"owner_email": claims["email"], "owner_uid": claims["sub"]},
                          "config": {"enabled": True, "calendar_ids": ["primary"], "consent_mode": "ask"}}, 0)
    cursor_key = "calendar-sweep/cursor"
    original = store.cas
    attempts = []
    peer_cursor = {"after": "calendar/peer.json", "write_id": "peer"}

    def faulting_cas(key, value, generation, **options):
        if key != cursor_key or bool(value["after"]) != (stage == "update"):
            return original(key, value, generation, **options)
        attempts.append((value, generation))
        if failure == "forbidden":
            raise Forbidden("private object diagnostic")
        if failure == "persistent":
            raise ServiceUnavailable("private object diagnostic")
        if failure == "limited" or len(attempts) <= {"throttle": 1, "twice": 2}.get(failure, 0):
            raise TooManyRequests("private object diagnostic")
        if len(attempts) == 1 and failure == "ambiguous":
            original(key, value, generation, **options)
            raise ReadTimeout("private object diagnostic")
        if failure == "competing":
            original(key, peer_cursor, generation, **options)
        if store.load(key)[1] != generation:
            raise PreconditionFailed("private object diagnostic")
        return original(key, value, generation, **options)

    monkeypatch.setattr(store, "cas", faulting_cas)
    response = post(client, "/internal/calendar/sync", {})
    assert "private object diagnostic" not in caplog.text
    if failure == "limited":
        assert response.status_code == 503
        assert len(attempts) == 3
        assert attempts[0] == attempts[1] == attempts[2]
        assert "TooManyRequests, HTTP 429" in caplog.text
    elif failure in {"forbidden", "persistent"}:
        assert response.status_code == 503
        expected = "Forbidden, HTTP 403" if failure == "forbidden" else "ServiceUnavailable, HTTP 503"
        assert f"Calendar sync cursor {stage} could not be confirmed ({expected})" in caplog.text
        assert len(attempts) == (1 if failure == "forbidden" else 2)
        assert (store.load(cursor_key)[0] or {}).get("after") == (owner_key + ".json" if stage == "wrap" else None)
    else:
        assert response.status_code == 200
        if failure == "competing":
            assert store.load(cursor_key)[0] == peer_cursor
            assert response.json["synced"] == (1 if stage == "wrap" else 0)
        else:
            assert response.json["synced"] == 1
            assert attempts[0] == attempts[1]
            if failure == "twice":
                assert attempts == [attempts[0]] * 3
            assert store.load(cursor_key)[0]["after"] == ""


def test_execution_callback_checks_token_owner_sequence_and_terminal_state(setup):
    client, store, claims, _, _ = setup
    execution, token = str(uuid.uuid4()), "x" * 64
    key = "executions/" + execution
    store.cas(key, {"execution_id": execution, "owner_id": claims["sub"], "owner_email": claims["email"],
        "event_id": "missing", "callback_hash": hashlib.sha256(token.encode()).hexdigest(),
        "created_at": datetime.now(UTC).isoformat(), "status": "requesting_entry"}, 0)
    body = {"execution_id": execution, "owner_id": claims["sub"], "status": "joined", "sequence": 2}
    def callback(body, auth=token):
        return client.post("/internal/bot/status", json=body, headers={"Authorization": "Bearer " + auth})
    assert callback(body, "wrong").status_code == 403
    assert callback({**body, "owner_id": "other"}).status_code == 403
    assert callback(body).json["status"] == "joined"
    assert callback({**body, "status": "awaiting_admission", "sequence": 1}).json["status"] == "joined"
    assert callback({**body, "status": "failed", "sequence": 3}).json["status"] == "failed"
    assert callback({**body, "status": "recording", "sequence": 4}).json["status"] == "failed"


def test_desktop_feed_is_owner_only_and_private(setup, monkeypatch):
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    client, _, claims, _, _ = setup
    post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    assert client.get("/calendar/desktop").status_code == 401
    response = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"})
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json["calendar_ids"] == ["primary"]
    assert response.json["events"][0]["join_url"] == "https://meet.google.com/abc-defg-hij"
    claims["sub"] = "new-identity"
    assert client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"}).status_code == 400


def test_desktop_state_requires_consent_owner_and_available_occurrence(setup, monkeypatch):
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    client, store, claims, calls, _ = setup
    connected = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json
    event_id = connected["events"][0]["id"]
    path = "/calendar/desktop/" + event_id + "/state"
    assert post(client, path, {"state": "joined"}).status_code == 400
    assert post(client, path, {"state": "requesting_entry", "recording_enabled_by_user": False}).status_code == 400
    assert post(client, path, {"state": "requesting_entry", "recording_enabled_by_user": True}).status_code == 200
    body = {"state": "joined", "participant_consent_attested": True}
    assert post(client, path, body).json["status"] == "joined"
    assert calls == []
    claims["sub"] = "new-identity"
    assert post(client, path, body).status_code == 400
    claims["sub"] = "owner-uid"
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    for field, value in [("status", "cancelled"), ("execution_id", str(uuid.uuid4()))]:
        state, generation = store.load(key)
        state["events"][event_id]["status"] = "scheduled"
        state["events"][event_id][field] = value
        store.cas(key, state, generation)
        assert post(client, path, body).status_code == 400


@pytest.fixture
def desktop_claims_setup(setup, monkeypatch):
    import calendar_runtime as runtime

    client, store, claims, calls, _ = setup
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "example.com")
    monkeypatch.setenv("REEL_MEETING_ALLOWED_DOMAIN", "example.com")
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    monkeypatch.setenv("REEL_DESKTOP_CLAIMS", "1")
    monkeypatch.delenv("MEETING_CLOUD_PROVIDERS", raising=False)
    clock = [datetime.now(UTC)]

    class ClaimClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0].astimezone(tz)

    monkeypatch.setattr(runtime, "datetime", ClaimClock)
    event = {"summary": "Externally hosted meeting", "iCalUID": "recurring@outside.example",
             "organizer": {"email": "organizer@outside.example"},
             "attendees": [{"email": "owner@example.com"}, {"email": "other@example.com"}],
             "start": {"dateTime": (clock[0] - timedelta(seconds=5)).isoformat()},
             "end": {"dateTime": (clock[0] + timedelta(minutes=35)).isoformat()},
             "originalStartTime": {"dateTime": (clock[0] - timedelta(days=1)).isoformat()},
             "hangoutLink": "https://meet.google.com/abc-defg-hij"}
    events = [event]

    def calendar(owner, _):
        prefix = owner.split("@")[0]
        return SimpleNamespace(list_calendars=available_calendars,
                               list_events=lambda *_: [{**event, "id": f"{prefix}-{i}"} for i, event in enumerate(events)])

    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: calendar)
    user = {"owner": ("owner@example.com", "owner-uid"), "other": ("other@example.com", "other-uid")}

    def authenticate(name):
        claims["email"], claims["sub"] = user[name]

    occurrence_ids = {}

    def connect(name):
        authenticate(name)
        response = post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
        assert response.status_code == 200
        occurrence_ids[name] = [e["id"] for e in response.json["events"]]

    def action(name, mode, claim_id, *, occurrence_index=0, extra=None):
        authenticate(name)
        endpoint = f"/calendar/desktop/{occurrence_ids[name][occurrence_index]}/claim"
        return post(client, endpoint, {"action": mode, "claim_id": claim_id,
                                      "participant_consent_attested": True, **(extra or {})})

    connect("owner")
    connect("other")
    return SimpleNamespace(client=client, store=store, claims=claims, clock=clock, calls=calls,
                         events=events, connect=connect, action=action, authenticate=authenticate, ids=occurrence_ids)


@pytest.fixture
def local_first_calendar(desktop_claims_setup, monkeypatch):
    import calendar_runtime as runtime

    test = desktop_claims_setup
    monkeypatch.setenv("REEL_LEGACY_DESKTOP_FIRST", "1")
    monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", "google_meet")
    calls = []

    class Scheduler:
        def schedule(self, *args, **kwargs):
            calls.append((args, kwargs))
            return "task"

    monkeypatch.setattr(runtime, "CloudTasks", Scheduler)

    def state(name):
        test.authenticate(name)
        return test.store.load("calendar/" + runtime.digest(test.claims["email"]))[0]

    def set_mode(name, mode):
        scope = state(name)["config"]["scope_revision"]
        assert post(test.client, "/calendar/settings", {"consent_mode": mode, "scope_revision": scope,
                    "participant_consent_attested": True}).status_code == 200
        return scope

    def occurrence(name):
        return state(name)["events"][test.ids[name][0]]

    def ready(name, **extra):
        test.authenticate(name)
        return post(test.client, "/calendar/desktop/ready", {"recording_enabled_by_user": True, **extra})

    def feed(name, *, local_first=True):
        test.authenticate(name)
        query = "?local_entry=1&local_first=1" if local_first else "?local_entry=1"
        return test.client.get("/calendar/desktop" + query, headers={"Authorization": "Bearer firebase"}).json

    def entry(name, action, claim_id, *, local_first=True):
        test.authenticate(name)
        data = {"action": action, "claim_id": claim_id, "recording_enabled_by_user": True}
        if local_first:
            data["local_first"] = True
        return post(test.client, f"/calendar/desktop/{test.ids[name][0]}/entry", data)

    def dispatch(name, *, retry=False):
        event = occurrence(name)
        core = runtime.CalendarMeetings(test.store, runtime.GoogleCalendarFactory(), Scheduler(),
            runtime.BotDispatcher(test.store), clock=lambda: test.clock[0],
            desktop_preference=lambda owner, saved, now: runtime.desktop_preference(test.store, owner, saved, now))
        return core.dispatch_callback(test.claims, event["id"], event["occurrence_start"],
                                      event.get("task_generation"), desktop_retry=retry)

    return SimpleNamespace(test=test, set_mode=set_mode, occurrence=occurrence, ready=ready, feed=feed,
                           entry=entry, dispatch=dispatch, scheduled=calls)


@pytest.mark.parametrize("provider, expected", [("google_meet", True), ("", False)])
def test_calendar_settings_advertises_desktop_local_first(local_first_calendar, monkeypatch, provider, expected):
    t = local_first_calendar
    t.set_mode("owner", "approved")
    monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", provider)
    response = t.test.client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"})
    assert response.status_code == 200
    assert response.json["capabilities"]["desktop_local_first"] is expected


def test_local_first_opt_in_requires_current_approved_scope(local_first_calendar):
    t = local_first_calendar
    claim_id = str(uuid.uuid4())
    assert t.ready("owner").json == {"ready": False}
    assert t.entry("owner", "reserve", claim_id).status_code == 409
    assert t.feed("owner")["local_first_approved"] is False
    scope = t.set_mode("owner", "approved")
    assert t.ready("owner", scope_revision="replaced").json == {"ready": False}
    assert t.ready("owner", scope_revision=scope).json == {"ready": True, "scope_revision": scope}
    assert t.feed("owner", local_first=False)["cloud_events"][0]["cloud_owns_entry"] is False
    feed = t.feed("owner")
    assert feed["local_first_approved"] is True and feed["scope_revision"] == scope
    assert feed["events"][0]["desktop_entry_required"] is True
    assert feed["events"][0]["desktop_local_first"] is True
    assert t.entry("owner", "reserve", claim_id, local_first=False).status_code == 409
    assert t.entry("owner", "reserve", claim_id).json == {"status": "reserved"}
    t.set_mode("owner", "ask")
    assert t.entry("owner", "begin", claim_id).status_code == 409
    assert t.entry("owner", "begin", claim_id, local_first=False).status_code == 409
    assert t.entry("owner", "release", claim_id).json == {"status": "released"}


@pytest.mark.parametrize("ready_expired", [False, True])
def test_local_first_absent_mac_keeps_original_cloud_timing(local_first_calendar, ready_expired):
    t = local_first_calendar
    t.set_mode("owner", "approved")
    t.test.clock[0] -= timedelta(seconds=175)
    if ready_expired:
        t.test.clock[0] -= timedelta(seconds=62)
        assert t.ready("owner").json["ready"] is True
        t.test.clock[0] += timedelta(seconds=62)
    assert t.dispatch("owner") == "requesting_entry"
    assert t.scheduled == []
    assert len(t.test.calls) == 1
    assert t.feed("owner")["cloud_events"][0]["cloud_owns_entry"] is True
    t.test.clock[0] += timedelta(seconds=220)
    assert t.entry("owner", "reserve", str(uuid.uuid4())).status_code == 409


@pytest.mark.parametrize("outcome", ["sleeps", "lease expires", "release", "begun", "denied"])
def test_shared_local_first_grace_and_leases_prevent_duplicate_entry(local_first_calendar, outcome):
    t = local_first_calendar
    for name in ("owner", "other"):
        t.set_mode(name, "approved")
    initial = t.test.clock[0]
    t.test.clock[0] = initial - timedelta(seconds=175)
    assert t.ready("owner").json["ready"] is True
    assert t.dispatch("other") == "scheduled"
    fallback = t.scheduled[-1][1]["desktop_retry_at"]
    assert fallback == initial + timedelta(seconds=40)
    assert not t.test.calls
    # The original task can be delivered again after readiness expires. The
    # occurrence still has a durable fallback at the same deadline.
    t.test.clock[0] = initial - timedelta(seconds=30)
    assert t.dispatch("other") == "scheduled"
    assert t.scheduled[-1][1]["desktop_retry_at"] == fallback
    t.test.clock[0] = initial
    claim = str(uuid.uuid4())
    if outcome != "sleeps":
        assert t.entry("owner", "reserve", claim).status_code == 200
    if outcome == "release":
        assert t.entry("owner", "release", claim).json == {"status": "released"}
        assert t.scheduled[-1][1]["desktop_retry_at"] == fallback
    if outcome == "begun":
        assert t.entry("owner", "begin", claim).json == {"status": "begun"}
    if outcome == "denied":
        assert t.entry("owner", "deny", claim).json == {"status": "denied"}
        assert t.entry("owner", "deny", claim).json == {"status": "denied"}
        assert t.entry("owner", "release", claim).status_code == 409
        assert t.feed("other")["cloud_events"][0]["entry_blocked"] is True
    t.test.clock[0] = fallback + timedelta(seconds=1)
    if outcome == "lease expires":
        assert t.dispatch("other", retry=True) == "scheduled"
        assert not t.test.calls
        retry = t.scheduled[-1][1]["desktop_retry_at"]
        assert initial + timedelta(seconds=180) < retry <= initial + timedelta(seconds=181)
        t.test.clock[0] = retry
    expected = {"begun": "desktop", "denied": "cancelled"}.get(outcome, "requesting_entry")
    assert t.dispatch("other", retry=True) == expected
    assert len(t.test.calls) == (expected == "requesting_entry")
    assert t.entry("owner", "reserve", str(uuid.uuid4())).status_code == 409


@pytest.mark.parametrize("change", ["revoked", "ended", "cancelled"])
def test_armed_fallback_never_uses_revoked_cancelled_or_ended_occurrence(local_first_calendar, change):
    t = local_first_calendar
    t.set_mode("owner", "approved")
    assert t.ready("owner").json["ready"] is True
    assert t.dispatch("owner") == "scheduled"
    t.test.clock[0] = t.scheduled[-1][1]["desktop_retry_at"]
    if change == "revoked":
        t.set_mode("owner", "ask")
    elif change == "ended":
        t.test.clock[0] += timedelta(hours=1)
    else:
        t.test.events[0]["status"] = "cancelled"
    status = t.dispatch("owner", retry=True)
    assert status != "requesting_entry"
    assert t.test.calls == []
    if change == "revoked":
        assert status == "awaiting_consent"
        response = post(t.test.client, f"/calendar/meetings/{t.test.ids['owner'][0]}/approve",
                        {"participant_consent_attested": True})
        assert response.status_code == 200 and response.json["status"] == "requesting_entry"
        assert len(t.test.calls) == 1



def test_desktop_claim_uses_one_recorder_across_invited_accounts_and_calendar_copies(desktop_claims_setup):
    setup = desktop_claims_setup
    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    assert setup.ids["owner"] != setup.ids["other"]
    assert setup.action("owner", "reserve", first).json == {"status": "reserved"}
    assert setup.action("owner", "reserve", first).json == {"status": "reserved"}
    alternate = setup.action("other", "reserve", second)
    assert alternate.status_code == 409
    assert alternate.json["retryable"] is True
    assert "owner@example.com" not in alternate.get_data(as_text=True)
    assert setup.action("other", "begin", first).status_code == 409
    assert setup.action("other", "release", first).status_code == 409
    assert setup.action("owner", "begin", first).json == {"status": "begun"}
    assert setup.action("owner", "begin", first).json == {"status": "begun"}
    setup.clock[0] += timedelta(minutes=5)
    blocked = setup.action("other", "reserve", second)
    assert blocked.status_code == 409
    assert blocked.json["retryable"] is False
    assert setup.calls == []


@pytest.mark.parametrize("failed_at", ["lease expired", "before begin", "during capture setup"])
def test_desktop_claim_allows_backup_until_recording_has_started(desktop_claims_setup, failed_at):
    setup = desktop_claims_setup
    first, backup = str(uuid.uuid4()), str(uuid.uuid4())
    assert setup.action("owner", "reserve", first).status_code == 200
    if failed_at == "lease expired":
        setup.clock[0] += timedelta(minutes=3, seconds=1)
    else:
        if failed_at == "during capture setup":
            assert setup.action("owner", "begin", first).status_code == 200
        assert setup.action("owner", "release", first).json == {"status": "released"}
        assert setup.action("owner", "release", first).json == {"status": "released"}
    assert setup.action("other", "reserve", backup).json == {"status": "reserved"}
    assert setup.action("owner", "begin", first).status_code == 409
    assert setup.action("owner", "release", first).status_code == 409
    assert setup.action("other", "begin", backup).json == {"status": "begun"}


def test_desktop_claim_uses_original_start_for_separate_recurring_occurrences(desktop_claims_setup):
    setup = desktop_claims_setup
    other_occurrence = {**setup.events[0],
                        "originalStartTime": {"dateTime": (setup.clock[0] - timedelta(days=2)).isoformat()}}
    setup.events.append(other_occurrence)
    setup.connect("other")
    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    assert setup.action("owner", "reserve", first).status_code == 200
    assert setup.action("other", "reserve", second).status_code == 409
    assert setup.action("other", "reserve", second, occurrence_index=1).status_code == 200
    assert setup.action("other", "begin", second, occurrence_index=1).status_code == 200


@pytest.mark.parametrize("action", ["reserve", "begin"])
@pytest.mark.parametrize("change", ["cancelled", "declined"])
def test_desktop_claim_rechecks_calendar_before_capture(desktop_claims_setup, action, change):
    setup = desktop_claims_setup
    first = str(uuid.uuid4())
    if action == "begin":
        assert setup.action("owner", "reserve", first).status_code == 200
    if change == "declined":
        setup.events[0]["attendees"][0]["responseStatus"] = "declined"
    else:
        setup.events[0]["status"] = "cancelled"
    assert setup.action("owner", action, first).status_code == 409
    assert setup.action("owner", "release", first).status_code == 200


def test_desktop_claim_keeps_an_already_started_recording(desktop_claims_setup):
    setup = desktop_claims_setup
    first = str(uuid.uuid4())
    assert setup.action("owner", "reserve", first).status_code == 200
    assert setup.action("owner", "begin", first).status_code == 200
    path = "/calendar/desktop/" + setup.ids["owner"][0] + "/state"
    assert post(setup.client, path, {"state": "joined", "participant_consent_attested": True}).status_code == 200
    assert setup.action("owner", "release", first).status_code == 409
    assert setup.action("other", "reserve", str(uuid.uuid4())).status_code == 409


def test_desktop_claim_release_is_honored_before_an_in_flight_reserve(desktop_claims_setup):
    setup = desktop_claims_setup
    first = str(uuid.uuid4())
    assert setup.action("owner", "release", first).status_code == 200
    assert setup.action("owner", "reserve", first).status_code == 409
    assert setup.action("other", "reserve", str(uuid.uuid4())).status_code == 200


def test_desktop_claim_retries_a_simultaneous_reservation_and_respects_the_winner(desktop_claims_setup, monkeypatch):
    setup = desktop_claims_setup
    first, second = str(uuid.uuid4()), str(uuid.uuid4())
    actual_cas = setup.store.cas
    competitor = []

    def racing_cas(key, data, generation, **kwargs):
        if key.startswith("desktopcapture/") and data["claim_id"] == first:
            winner = {**data, "owner": hashlib.sha256(b"other-uid").hexdigest(),
                      "event_id": setup.ids["other"][0], "claim_id": second}
            competitor.append(actual_cas(key, winner, generation, **kwargs))
        return actual_cas(key, data, generation, **kwargs)

    monkeypatch.setattr(setup.store, "cas", racing_cas)
    assert setup.action("owner", "reserve", first).status_code == 409
    assert competitor == [1]
    assert setup.action("other", "begin", second).status_code == 200


@pytest.mark.parametrize("disabled", ["flag", "public", "cloud"])
def test_desktop_claims_stay_disabled_otherwise(desktop_claims_setup, monkeypatch, disabled):
    setup = desktop_claims_setup
    if disabled == "flag":
        monkeypatch.delenv("REEL_DESKTOP_CLAIMS")
    elif disabled == "public":
        monkeypatch.setenv("REEL_ACCOUNT_ACCESS", "public")
        setup.claims["firebase"] = {"sign_in_provider": "google.com", "identities": {"google.com": ["google-subject"]}}
    else:
        monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", "google_meet")
    auth = {"Authorization": "Bearer firebase"}
    feed = setup.client.get("/calendar/desktop", headers=auth)
    assert feed.status_code == 200
    if disabled == "public":
        assert "desktop_claims" not in feed.json
    else:
        assert feed.json["desktop_claims"] is False
    assert setup.action("owner", "reserve", str(uuid.uuid4())).status_code == 404


def test_desktop_claim_rejects_untrusted_occurrence_and_checks_rollover_cloud_claim(desktop_claims_setup):
    import calendar_runtime as runtime

    setup = desktop_claims_setup
    claim_id = str(uuid.uuid4())
    setup.authenticate("owner")
    client_auth = {"Authorization": "Bearer firebase"}
    assert setup.client.get("/calendar/desktop", headers=client_auth).json["desktop_claims"] is True
    path = "/calendar/desktop/" + setup.ids["owner"][0] + "/claim"
    for action in ("reserve", "release"):
        assert post(setup.client, path, {"action": action, "claim_id": claim_id, "recording_enabled_by_user": True}).status_code == 200
    assert setup.action("owner", "reserve", claim_id, extra={"join_url": "https://attacker.invalid"}).status_code == 400
    assert setup.action("owner", "reserve", claim_id.upper()).status_code == 400
    assert post(setup.client, "/calendar/desktop/" + setup.ids["other"][0] + "/claim",
                {"action": "reserve", "claim_id": claim_id, "participant_consent_attested": True}).status_code == 409
    state, _ = setup.store.load("calendar/" + runtime.digest("owner@example.com"))
    cloud_key = runtime.shared_cloud_capture_key(state["events"][setup.ids["owner"][0]])
    setup.store.cas(cloud_key, {"capture_deadline": (setup.clock[0] + timedelta(minutes=2)).isoformat()}, 0)
    assert setup.action("owner", "reserve", claim_id).status_code == 409


def test_desktop_provider_disables_cloud_dispatch(setup, monkeypatch):
    client, _, _, calls, _ = setup
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    connected = post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    assert connected.json["capabilities"]["provider"] == "desktop"
    assert connected.json["capabilities"]["bot"] is False
    assert post(client, "/calendar/browser", {"meeting_url": "https://meet.google.com/abc-defg-hij",
        "participant_consent_attested": True}).status_code == 503
    assert calls == []


@pytest.mark.parametrize("hybrid", [False, True])
@pytest.mark.parametrize("event_minutes", [1.5, 240])
def test_dispatcher_emits_teams_compatible_display_name(monkeypatch, hybrid, event_minutes):
    import re
    import calendar_runtime as runtime
    from google.cloud import storage
    from test_app import FakeStore

    monkeypatch.delenv("MEETING_CAPTURE_PROVIDER", raising=False)
    if hybrid:
        monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
        monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", "teams")
    monkeypatch.setenv("BOT_JOB_NAME", "projects/test/locations/us-central1/jobs/bot")
    monkeypatch.setenv("BOT_BUCKET", "private-test-bucket")
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting.example")
    owner, owner_uid = "owner@example.com", "owner-uid"
    dispatch_now = datetime(2026, 11, 17, 14, 2, 51, tzinfo=UTC)
    store = FakeStore()
    event = {"id": "qa-event", "title": "QA meeting", "start": dispatch_now.isoformat(),
             "end": (dispatch_now + timedelta(minutes=event_minutes)).isoformat(),
             "join_url": "https://teams.microsoft.com/l/meetup-join/qa/0", "attendees": [owner], "calendar_id": "primary", "attempted": True, "status": "dispatching"}
    saved_event = dict(event, attendee_names={owner: "Meeting Owner", "unlisted@example.com": "Unlisted Name"})
    store.cas("calendar/" + runtime.digest(owner), {
        "identity": {"owner_uid": owner_uid}, "config": {"enabled": True, "calendar_ids": ["primary"]}, "events": {event["id"]: saved_event}}, 0)
    uploaded = []

    class Blob:
        def upload_from_string(self, value, **kwargs):
            uploaded.append(json.loads(value))

    class Bucket:
        def blob(self, path):
            return Blob()

    class StorageClient:
        def bucket(self, name):
            return Bucket()

    monkeypatch.setattr(storage, "Client", StorageClient)

    class Response:
        status_code = 200
        def raise_for_status(self): pass
        def json(self): return {"name": "operation"}

    class Session:
        def post(self, *args, **kwargs): return Response()

    monkeypatch.setattr(runtime, "cloud_session", lambda: Session())
    runtime.BotDispatcher(store, clock=lambda: dispatch_now)(owner, event)

    # The recorder may follow an overrun for two hours, within three hours overall.
    assert uploaded[0]["capture_deadline"] == (dispatch_now + timedelta(minutes=min(event_minutes + 120, 180))).isoformat()
    assert uploaded[0]["max_duration_seconds"] == min((event_minutes + 120) * 60, 10800)
    assert uploaded[0]["scheduled_end"] == event["end"]
    assert uploaded[0]["join_not_before"] == (dispatch_now - timedelta(seconds=20)).isoformat()
    assert "attendee_names" not in uploaded[0]
    record, _ = store.load("executions/" + uploaded[0]["execution_id"])
    assert record["attendee_names"] == {owner: "Meeting Owner"}
    display_name = uploaded[0]["display_name"]
    assert display_name == "Notetaker AI - recording"
    assert re.fullmatch(r"[A-Za-z0-9 '._@-]+", display_name)
    # A retry after the launch claim was saved but before the owner-event write
    # must recover this receipt, without creating an untracked follower.
    owner_key = "calendar/" + runtime.digest(owner)
    state, generation = store.load(owner_key)
    del state["events"][event["id"]]["execution_id"]
    store.cas(owner_key, state, generation)
    runtime.BotDispatcher(store, clock=lambda: dispatch_now)(owner, event)
    assert len(uploaded) == 1
    assert store.load(owner_key)[0]["events"][event["id"]]["execution_id"] == uploaded[0]["execution_id"]



def test_completed_callback_requires_exact_audio_and_queues_before_ack(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    execution, token = str(uuid.uuid4()), 'x' * 64
    key = 'executions/' + execution
    store.cas(key, {'execution_id': execution, 'owner_id': claims['sub'], 'owner_email': claims['email'],
        'event_id': 'event', 'callback_hash': hashlib.sha256(token.encode()).hexdigest(),
        'created_at': datetime.now(UTC).isoformat(), 'status': 'recording',
        'output_bucket': 'private-test-bucket', 'output_prefix': 'private/' + execution + '/'}, 0)
    calls = []
    monkeypatch.setattr(runtime, 'bind_audio_generation', lambda record: 123, raising=False)
    monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda self, identity: calls.append(identity), raising=False)
    body = {'execution_id': execution, 'owner_id': claims['sub'], 'status': 'completed', 'sequence': 3,
            'artifacts': {'system-audio.wav': {'gcs_uri': 'gs://private-test-bucket/private/' + execution + '/system-audio.wav'}}}
    response = client.post('/internal/bot/status', json=body, headers={'Authorization': 'Bearer ' + token})
    assert response.status_code == 200
    assert calls == [execution]
    record, _ = store.load(key)
    assert record['audio_generation'] == 123
    assert record['artifacts'] == {'system-audio.wav': True}


def test_completed_callback_rejects_other_artifact_and_replay_keeps_generation(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    execution, token = str(uuid.uuid4()), 'x' * 64
    prefix = 'private/' + execution + '/'
    key = 'executions/' + execution
    store.cas(key, {'execution_id': execution, 'owner_id': claims['sub'], 'owner_email': claims['email'],
        'event_id': 'event', 'callback_hash': hashlib.sha256(token.encode()).hexdigest(),
        'created_at': datetime.now(UTC).isoformat(), 'status': 'recording',
        'output_bucket': 'private-test-bucket', 'output_prefix': prefix}, 0)
    bindings, scheduled = [], []
    monkeypatch.setattr(runtime, 'bind_audio_generation', lambda record: bindings.append(1) or 17)
    monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda self, identity: scheduled.append(identity), raising=False)
    body = {'execution_id': execution, 'owner_id': claims['sub'], 'status': 'completed', 'sequence': 3,
            'artifacts': {'system-audio.wav': {'gcs_uri': 'gs://private-test-bucket/other/system-audio.wav'}}}
    def callback():
        return client.post('/internal/bot/status', json=body, headers={'Authorization': 'Bearer ' + token})
    assert callback().status_code == 400
    assert bindings == [] and scheduled == []
    body['artifacts']['system-audio.wav']['gcs_uri'] = 'gs://private-test-bucket/' + prefix + 'system-audio.wav'
    assert callback().status_code == 200
    assert callback().status_code == 200
    assert bindings == [1] and scheduled == [execution, execution]
    assert store.load(key)[0]['audio_generation'] == 17


def test_processing_endpoint_rejects_untrusted_and_extra_identity(setup, monkeypatch):
    client, _, _, _, _ = setup
    assert post(client, '/internal/bot/process', {'execution_id': str(uuid.uuid4())}).status_code == 403


@pytest.mark.parametrize('valid', [True, False])
def test_captions_are_bound_once_only_for_exact_execution_path(setup, monkeypatch, valid):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    execution, token = str(uuid.uuid4()), 'x' * 64
    prefix = 'private/' + execution + '/'
    key = 'executions/' + execution
    store.cas(key, {'execution_id': execution, 'owner_id': claims['sub'], 'owner_email': claims['email'],
        'event_id': 'event', 'callback_hash': hashlib.sha256(token.encode()).hexdigest(),
        'created_at': datetime.now(UTC).isoformat(), 'status': 'recording',
        'output_bucket': 'private-test-bucket', 'output_prefix': prefix}, 0)
    bindings = []
    monkeypatch.setattr(runtime, 'bind_audio_generation', lambda record: 17)
    monkeypatch.setattr(runtime, 'bind_captions_generation', lambda record: bindings.append(1) or 23)
    monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda *args: None, raising=False)
    uri = 'gs://private-test-bucket/' + prefix
    body = {'execution_id': execution, 'owner_id': claims['sub'], 'status': 'completed', 'sequence': 3,
            'artifacts': {'system-audio.wav': {'gcs_uri': uri + 'system-audio.wav'},
                         'captions.json': {'gcs_uri': uri + 'captions.json' if valid else 'gs://other/captions.json'}}}
    for _ in range(2):
        assert client.post('/internal/bot/status', json=body, headers={'Authorization': 'Bearer ' + token}).status_code == 200
        # A later callback cannot supply a different caption object after absence was pinned.
        body['artifacts']['captions.json']['gcs_uri'] = uri + 'captions.json'
    assert bindings == ([1] if valid else [])
    assert store.load(key)[0]['captions_generation'] == (23 if valid else 0)


def test_callback_replay_cannot_erase_or_invent_transcript_artifacts(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    execution, token = str(uuid.uuid4()), 'x' * 64
    prefix = 'private/' + execution + '/'
    key = 'executions/' + execution
    store.cas(key, {'execution_id': execution, 'owner_id': claims['sub'], 'owner_email': claims['email'],
        'event_id': 'event', 'callback_hash': hashlib.sha256(token.encode()).hexdigest(),
        'created_at': datetime.now(UTC).isoformat(), 'status': 'completed', 'sequence': 3,
        'audio_generation': 17, 'artifacts': {'transcript.txt': True},
        'output_bucket': 'private-test-bucket', 'output_prefix': prefix}, 0)
    monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda self, identity: None, raising=False)
    uri = 'gs://private-test-bucket/' + prefix
    body = {'execution_id': execution, 'owner_id': claims['sub'], 'status': 'completed', 'sequence': 3,
            'artifacts': {'system-audio.wav': {'gcs_uri': uri + 'system-audio.wav'},
                          'summary.json': {'gcs_uri': uri + 'summary.json'}}}
    assert client.post('/internal/bot/status', json=body, headers={'Authorization': 'Bearer ' + token}).status_code == 200
    assert store.load(key)[0]['artifacts'] == {'transcript.txt': True, 'system-audio.wav': True}


def test_processing_uses_separate_retry_queue(monkeypatch):
    import calendar_runtime as runtime
    monkeypatch.setenv('CALENDAR_TASK_QUEUE', 'projects/test/locations/us-central1/queues/three-attempt-joins')
    monkeypatch.setenv('PROCESSING_TASK_QUEUE', 'projects/test/locations/us-central1/queues/durable-processing')
    monkeypatch.setenv('MEETING_SERVICE_URL', 'https://meeting.example')
    monkeypatch.setenv('INTERNAL_SERVICE_ACCOUNT', 'task@example.iam.gserviceaccount.com')
    class Response:
        def raise_for_status(self): pass
        def json(self): return {'name': 'created'}
    calls = []
    class Session:
        def post(self, url, **kwargs):
            calls.append((url, kwargs['json']['task']))
            return Response()
    monkeypatch.setattr(runtime, 'cloud_session', lambda: Session())
    runtime.CloudTasks().schedule_processing(str(uuid.uuid4()))
    assert '/queues/durable-processing/tasks' in calls[0][0]
    assert 'name' not in calls[0][1]
    assert calls[0][1]['dispatchDeadline'] == '600s'


def test_callback_outage_is_reconciled_from_persisted_outbox(setup, monkeypatch):
    import calendar_runtime as runtime
    import types
    client, store, claims, _, _ = setup
    execution, token = str(uuid.uuid4()), 'x' * 64
    key = 'executions/' + execution
    store.cas(key, {'execution_id': execution, 'owner_id': claims['sub'], 'owner_email': claims['email'],
        'event_id': 'event', 'callback_hash': hashlib.sha256(token.encode()).hexdigest(),
        'created_at': datetime.now(UTC).isoformat(), 'status': 'recording',
        'output_bucket': 'private-test-bucket', 'output_prefix': 'private/' + execution + '/'}, 0)
    monkeypatch.setattr(runtime, 'bind_audio_generation', lambda record: 5)
    monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda *args: (_ for _ in ()).throw(RuntimeError('unavailable')), raising=False)
    body = {'execution_id': execution, 'owner_id': claims['sub'], 'status': 'completed', 'sequence': 3,
            'artifacts': {'system-audio.wav': {'gcs_uri': 'gs://private-test-bucket/private/' + execution + '/system-audio.wav'}}}
    for _ in range(3):
        assert client.post('/internal/bot/status', json=body, headers={'Authorization': 'Bearer ' + token}).status_code == 500
    assert store.load(key)[0]['processing_enqueue_needed'] is True
    store.prefix = ''
    store.bucket = types.SimpleNamespace(list_blobs=lambda prefix, **kwargs: [types.SimpleNamespace(name=key + '.json')])
    queued = []
    scheduler = types.SimpleNamespace(schedule_processing=lambda value, **kwargs: queued.append(value))
    assert runtime.reconcile_processing(store, scheduler) == (1, 0)
    assert queued == [execution] and store.load(key)[0]['processing_enqueue_needed'] is False


def test_terminal_callback_replay_keeps_artifacts_and_never_enqueues(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    for terminal in ('delivered', 'no_speech', 'transcript_too_long', 'review_required'):
        execution, token = str(uuid.uuid4()), 'x' * 64
        key, prefix = 'executions/' + execution, 'private/' + execution + '/'
        store.cas(key, {'execution_id': execution, 'owner_id': claims['sub'], 'owner_email': claims['email'],
            'event_id': 'event', 'callback_hash': hashlib.sha256(token.encode()).hexdigest(),
            'created_at': datetime.now(UTC).isoformat(), 'status': 'completed', 'sequence': 3,
            'processing_status': terminal, 'notion_status': terminal, 'audio_generation': 17,
            'artifacts': {'transcript.txt': True}, 'output_bucket': 'private-test-bucket', 'output_prefix': prefix}, 0)
        monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda *args: pytest.fail('terminal replay queued'), raising=False)
        body = {'execution_id': execution, 'owner_id': claims['sub'], 'status': 'completed', 'sequence': 3,
                'artifacts': {'system-audio.wav': {'gcs_uri': 'gs://private-test-bucket/' + prefix + 'system-audio.wav'}}}
        response = client.post('/internal/bot/status', json=body, headers={'Authorization': 'Bearer ' + token})
        assert response.status_code == 200 and response.json['notion_status'] == terminal
        saved, _ = store.load(key)
        assert saved['processing_status'] == terminal and saved['artifacts']['transcript.txt']


def test_enqueue_ack_never_clears_newer_stage_outbox(setup):
    import calendar_runtime as runtime
    import types
    _, store, _, _, _ = setup
    execution = str(uuid.uuid4())
    key = 'executions/' + execution
    store.cas(key, {'status': 'completed', 'processing_step': 0, 'processing_enqueue_needed': True}, 0)
    def advance(_):
        saved, gen = store.load(key)
        saved.update(processing_step=1, processing_enqueue_needed=True)
        store.cas(key, saved, gen)
    assert runtime.enqueue_processing(store, execution, types.SimpleNamespace(schedule_processing=advance))
    assert store.load(key)[0]['processing_enqueue_needed'] is True


def test_reconciliation_cursor_progresses_past_history_and_permanent_failures(setup):
    import calendar_runtime as runtime
    import types
    _, store, _, _, _ = setup
    store.prefix = ''
    ids = [str(uuid.UUID(int=i)) for i in range(1, 76)]
    for i, execution in enumerate(ids):
        store.cas('executions/' + execution, {'status': 'completed', 'processing_step': 0,
            'processing_enqueue_needed': i >= 60}, 0)
    calls = []
    class Scheduler:
        def schedule_processing(self, execution, **kwargs):
            assert kwargs == {'timeout': 1}
            calls.append(execution)
            if execution in ids[60:67]:
                raise RuntimeError('permanent')
    class Bucket:
        def list_blobs(self, prefix, **kwargs):
            assert kwargs['max_results'] == 50 and kwargs['timeout'] == 1 and kwargs['retry'] is None
            names = sorted('executions/' + x + '.json' for x in ids)
            return [types.SimpleNamespace(name=n) for n in names if n >= kwargs['start_offset']][:50]
    store.bucket = Bucket()
    for _ in range(3):
        runtime.reconcile_processing(store, Scheduler(), clock=lambda: 0)
    assert ids[-1] in calls
    assert all(x in calls for x in ids[60:67])
    assert store.load('executions/' + ids[-1])[0]['processing_enqueue_needed'] is False
    assert store.load('executions/' + ids[60])[0]['processing_enqueue_needed'] is True


def test_reconciliation_cursor_cas_race_revisits_instead_of_losing_work(setup):
    import calendar_runtime as runtime
    import types
    _, store, _, _, _ = setup
    store.prefix = ''
    identity = str(uuid.uuid4())
    key = 'executions/' + identity
    store.cas(key, {'status': 'completed', 'processing_enqueue_needed': True}, 0)
    store.bucket = types.SimpleNamespace(list_blobs=lambda prefix, **kwargs: [types.SimpleNamespace(name=key + '.json')])
    calls = []
    scheduler = types.SimpleNamespace(schedule_processing=lambda value, **kwargs: calls.append(value))
    real_cas = store.cas
    def race(key, value, generation, **kwargs):
        if key == 'processing-sweep/cursor':
            raise RuntimeError('another sweep won')
        return real_cas(key, value, generation, **kwargs)
    store.cas = race
    assert runtime.reconcile_processing(store, scheduler, clock=lambda: 0) == (1, 0)
    store.cas = real_cas
    assert runtime.reconcile_processing(store, scheduler, clock=lambda: 0) == (0, 0)
    assert calls == [identity]


def test_reconciliation_stops_before_budget_and_persists_last_examined(setup):
    import calendar_runtime as runtime
    import types
    _, store, _, _, _ = setup
    store.prefix = ''
    ids = [str(uuid.UUID(int=i)) for i in range(1, 5)]
    for identity in ids:
        store.cas('executions/' + identity, {'status': 'completed', 'processing_enqueue_needed': False}, 0)
    store.bucket = types.SimpleNamespace(list_blobs=lambda prefix, **kw: [types.SimpleNamespace(name='executions/' + x + '.json') for x in ids])
    ticks = iter([0, 1, 20])
    assert runtime.reconcile_processing(store, types.SimpleNamespace(), clock=lambda: next(ticks)) == (0, 0)
    assert store.load('processing-sweep/cursor')[0]['after'] == 'executions/' + ids[0] + '.json'


def test_review_required_status_is_visible_and_notion_action_does_not_enqueue(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    assert post(client, '/calendar/connect', {'calendar_ids': ['primary']}).status_code == 200
    key = 'calendar/' + runtime.digest(claims['email'])
    state, generation = store.load(key)
    event_id = next(iter(state['events']))
    execution = str(uuid.uuid4())
    state['events'][event_id]['execution_id'] = execution
    store.cas(key, state, generation)
    store.cas('executions/' + execution, {'execution_id': execution, 'owner_id': claims['sub'],
        'status': 'completed', 'audio_generation': 1, 'processing_status': 'review_required',
        'notion_status': 'review_required', 'artifacts': {'transcript.txt': True}}, 0)
    monkeypatch.setattr(runtime.CloudTasks, 'schedule_processing', lambda *args: pytest.fail('review queued'), raising=False)
    response = client.get('/calendar/settings', headers={'Authorization': 'Bearer firebase'})
    item = next(x for x in response.json['events'] if x['id'] == event_id)
    assert item['notion_status'] == 'review_required' and item['transcript_available']
    assert 'Review the transcript' in item['detail']
    response = post(client, '/calendar/meetings/' + event_id + '/notion', {})
    assert response.status_code == 200 and response.json['status'] == 'review_required'


def hybrid_calendar(setup, monkeypatch, pilot="teams"):
    import calendar_runtime as runtime
    client, store, claims, calls, tasks = setup
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", pilot)
    monkeypatch.setenv("MEETING_CLOUD_OWNER_EMAILS", " OWNER@example.com ")
    now = datetime.now(UTC)
    items = [{"id": provider, "summary": provider, "organizer": {"email": claims["email"]},
              "start": {"dateTime": (now - timedelta(seconds=1)).isoformat()},
              "end": {"dateTime": (now + timedelta(minutes=30)).isoformat()}, "hangoutLink": url}
             for provider, url in [("teams", "https://teams.microsoft.com/meet/123456789?p=private"),
                                   ("meet", "https://meet.google.com/abc-defg-hij"),
                                   ("zoom", "https://acme.zoom.us/j/123456789")]]
    class Calendar:
        list_calendars = staticmethod(available_calendars)

        def list_events(self, *args):
            return items
    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: lambda *args: Calendar())
    return post(client, "/calendar/connect", {"calendar_ids": ["primary"]}), items


def shared_calendar(setup, monkeypatch, *, difference=None, uncertain=False, pilot="teams"):
    import calendar_runtime as runtime
    from google.cloud import storage
    client, store, claims, _, _ = setup
    owners = ["owner@example.com", "other@example.com", "absent@example.com"]
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", ",".join(owners))
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", pilot)
    monkeypatch.setenv("MEETING_CLOUD_OWNER_EMAILS", ",".join(owners))
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting.example")
    monkeypatch.setattr(runtime, "BotDispatcher", RealBotDispatcher)
    now = datetime.now(UTC)
    items = {}
    for index, owner in enumerate(owners):
        item = {"id": "copy-" + str(index), "iCalUID": "invitation@example.com", "summary": "Shared meeting",
                "organizer": {"email": owners[0], "displayName": "Meeting Organizer"},
                "attendees": [{"email": email, "responseStatus": "accepted"} for email in owners],
                "start": {"dateTime": (now - timedelta(seconds=1)).isoformat()},
                "end": {"dateTime": (now + timedelta(minutes=30)).isoformat()},
                "hangoutLink": ("https://meet.google.com/abc-defg-hij" if pilot == "google_meet"
                                 else "https://teams.microsoft.com/meet/123456789")
                                 + ("/?p=second" if index else "?p=first")}
        item["attendees"][1]["displayName"] = f"Guest Name {index}"
        if index == 1:
            if difference == "uid": item["iCalUID"] = "private-invitation@example.com"
            if difference == "organizer": item["organizer"] = {"email": owners[2]}
            if difference == "roster": item["attendees"].append({"email": "private@example.com"})
            if difference == "missing_uid": item.pop("iCalUID")
        items[owner] = item
    class Calendar:
        list_calendars = staticmethod(available_calendars)

        def __init__(self, owner): self.owner = owner
        def list_events(self, *args): return [items[self.owner]]
    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: lambda owner, *_: Calendar(owner))
    launches = []
    class Blob:
        def upload_from_string(self, *args, **kwargs): pass
    class Bucket:
        def blob(self, path): return Blob()
    class StorageClient:
        def bucket(self, name): return Bucket()
    class Response:
        status_code = 200
        def raise_for_status(self): pass
        def json(self): return {"name": "operation"}
    class Session:
        def post(self, *args, **kwargs):
            launches.append(kwargs)
            if uncertain: raise TimeoutError("Cloud Run response lost")
            return Response()
    monkeypatch.setattr(storage, "Client", StorageClient)
    monkeypatch.setattr(runtime, "cloud_session", lambda: Session())
    events = {}
    def select(owner):
        claims.update(email=owner, sub=owner.split("@")[0] + "-uid")
    for owner in owners:
        select(owner)
        connected = post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
        assert connected.status_code == 200
        events[owner] = connected.json["events"][0]["id"]
        assert post(client, "/calendar/settings", {"consent_mode": "approved", "participant_consent_attested": True,
                    "scope_revision": connected.json["config"]["scope_revision"]}).status_code == 200
    def dispatch(owner):
        select(owner)
        core = runtime.CalendarMeetings(store, runtime.GoogleCalendarFactory(), runtime.CloudTasks(), RealBotDispatcher(store))
        state, _ = core._load(owner)
        saved = state["events"][events[owner]]
        return core.dispatch_callback(dict(claims), saved["id"], saved["occurrence_start"])
    return owners, events, select, dispatch, launches


@pytest.mark.parametrize("uncertain", [False, True])
@pytest.mark.parametrize("pilot", ["teams", "google_meet"])
def test_shared_invitation_three_owners_launch_once_with_absent_attendee(setup, monkeypatch, uncertain, pilot):
    owners, events, _, dispatch, launches = shared_calendar(setup, monkeypatch, uncertain=uncertain, pilot=pilot)
    _, store, _, _, _ = setup
    for owner in owners:
        assert dispatch(owner) == "requesting_entry"
        assert dispatch(owner) == "requesting_entry"
    assert len(launches) == 1
    records = [value[0] for key, value in store.data.items() if key.startswith("executions/")]
    assert len(records) == 1 and set(records[0]["attendees"]) == set(owners)
    assert records[0]["attendee_names"] == {owners[0]: "Meeting Organizer", owners[1]: "Guest Name 0"}
    claims = [value[0] for key, value in store.data.items() if key.startswith("sharedcapture/")]
    assert len(claims) == 1 and claims[0]["capture_deadline"]
    for owner in owners:
        saved = store.load("calendar/" + hashlib.sha256(owner.encode()).hexdigest())[0]["events"][events[owner]]
        assert saved["attempted"] is True
        assert bool(saved.get("execution_id")) == (owner == owners[0])


@pytest.mark.parametrize("choice", ["decline", "disconnect", "ask"])
def test_shared_invitation_personal_choice_preserves_another_owners_approval(setup, monkeypatch, choice):
    owners, events, select, dispatch, launches = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    first, second, third = owners
    select(first)
    assert post(client, "/calendar/settings", {"consent_mode": "ask"}).status_code == 200
    assert dispatch(first) == "awaiting_consent"
    if choice == "decline":
        assert post(client, f"/calendar/meetings/{events[first]}/decline", {}).json["status"] == "cancelled"
    elif choice == "disconnect":
        assert post(client, "/calendar/disconnect", {}).status_code == 200

    select(second)
    assert post(client, "/calendar/settings", {"consent_mode": "ask"}).status_code == 200
    assert dispatch(second) == "awaiting_consent"
    assert not launches
    path = f"/calendar/meetings/{events[second]}/approve"
    assert post(client, path, {}).status_code == 400
    assert post(client, path, {"participant_consent_attested": True}).json["status"] == "requesting_entry"
    assert dispatch(third) == "requesting_entry"
    assert len(launches) == 1
    records = [value[0] for key, value in store.data.items() if key.startswith("executions/")]
    assert len(records) == 1 and records[0]["owner_email"] == second
    first_state, _ = store.load("calendar/" + hashlib.sha256(first.encode()).hexdigest())
    first_event = first_state["events"][events[first]]
    assert first_event["status"] == ("awaiting_consent" if choice == "ask" else "cancelled")
    assert not first_event.get("execution_id") and not first_event.get("shared_claim")


def test_shared_invitation_provider_denial_blocks_another_owners_later_approval(setup, monkeypatch):
    owners, events, select, dispatch, launches = shared_calendar(setup, monkeypatch, pilot="google_meet")
    client, store, _, _, _ = setup
    assert dispatch(owners[0]) == "requesting_entry"
    key = next(key for key in store.data if key.startswith("executions/"))
    record, generation = store.load(key)
    token = "callback-token"
    record["callback_hash"] = hashlib.sha256(token.encode()).hexdigest()
    store.cas(key, record, generation)
    denied = client.post("/internal/bot/status", json={"execution_id": record["execution_id"],
        "owner_id": record["owner_id"], "status": "failed", "sequence": 1, "detail": "denied"},
        headers={"Authorization": "Bearer " + token})
    assert denied.json["status"] == "failed"

    select(owners[1])
    assert post(client, "/calendar/settings", {"consent_mode": "ask"}).status_code == 200
    assert dispatch(owners[1]) == "awaiting_consent"
    assert post(client, f"/calendar/meetings/{events[owners[1]]}/approve",
                {"participant_consent_attested": True}).status_code == 200
    assert dispatch(owners[2]) == "requesting_entry"
    assert len(launches) == 1
    select(owners[1])
    follower = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert follower["status"] == "failed"
    assert "execution_id" not in follower and "failure_category" not in follower


@pytest.mark.parametrize("difference", ["uid", "organizer", "roster", "missing_uid"])
def test_shared_capture_keeps_distinct_or_unidentified_invitations_separate(setup, monkeypatch, difference):
    owners, _, _, dispatch, launches = shared_calendar(setup, monkeypatch, difference=difference)
    for owner in owners[:2]: dispatch(owner)
    assert len(launches) == 2


def test_shared_capture_follower_sees_status_without_leader_private_receipts(setup, monkeypatch):
    owners, events, select, dispatch, _ = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    for owner in owners[:2]: dispatch(owner)
    key = next(key for key in store.data if key.startswith("executions/"))
    record, generation = store.load(key)
    record.update(status="recording", notion_status="delivered", notion_url="https://notion.so/private-leader",
                  artifacts={"recording.mp4": {"gcs_uri": "gs://private/video"}})
    store.cas(key, record, generation)
    select(owners[1])
    response = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"})
    public = response.json["events"][0]
    assert public["status"] == "recording" and public["notion_status"] == "delivered"
    assert public["detail"] == f"Meeting is being recorded for this invitation. Notes appear in {NOTES_LOCATION}."
    assert all(field not in public for field in ["notion_url", "video_available", "transcript_available", "shared_claim", "execution_id"])
    path = "/calendar/meetings/" + events[owners[1]]
    assert client.get(path + "/artifacts/video", headers={"Authorization": "Bearer firebase"}).status_code == 400
    assert post(client, path + "/notion", {}).status_code == 400


@pytest.mark.parametrize(("detail", "category"), [
    ("media_start_failed", "startup"),
    ("join_not_available", "startup"),
    ("admission_timeout", "lobby_timeout"),
    ("denied", "lobby_denied"),
    ("google_auth_profile_unavailable", "auth"),
    ("google_auth_sign_in_required", "auth"),
    ("google_auth_unexpected_page", "auth"),
    ("google_auth_navigation_unavailable", "auth"),
    ("google_auth_indicator_unavailable", "auth"),
    ("provider_sign_in_required", "auth"),
    ("provider_verification_required", "auth"),
    ("provider_automation_blocked", "auth"),
    ("provider_notes_consent_required", "auth"),
    ("media_stalled", "capture_interrupted"),
    ("meeting_connection_lost", "capture_interrupted"),
    ("meeting_access_lost", "capture_interrupted"),
    ("execution_stopped", "capture_interrupted"),
    ("entry_authorization_failed", "startup"),
    ("https://private.example/meeting", None),
    ({"unexpected": "callback value"}, None),
])
def test_cloud_failure_category_is_allowlisted_and_visible_only_to_the_owner(setup, monkeypatch, capsys, detail, category):
    import calendar_runtime as runtime
    owners, events, select, dispatch, launches = shared_calendar(setup, monkeypatch, pilot="google_meet")
    client, store, _, _, _ = setup
    for owner in owners[:2]:
        dispatch(owner)
    key = next(key for key in store.data if key.startswith("executions/"))
    record, generation = store.load(key)
    token = "callback-token"
    record["callback_hash"] = hashlib.sha256(token.encode()).hexdigest()
    calendar, _ = store.load("calendar/" + runtime.digest(owners[0]))
    record.update(gce_pilot=True, event_fingerprint=runtime.gce_event_fingerprint(calendar["events"][events[owners[0]]]))
    store.cas(key, record, generation)
    body = {"execution_id": record["execution_id"], "owner_id": record["owner_id"], "status": "failed",
            "sequence": 1, "detail": detail}
    headers = {"Authorization": "Bearer " + token}
    assert client.post("/internal/bot/status", json=body, headers=headers).json["status"] == "failed"
    replay = {**body, "detail": "denied", "sequence": 2}
    assert client.post("/internal/bot/status", json=replay, headers=headers).json["status"] == "failed"
    failed, _ = store.load(key)
    assert failed.get("failure_category") == category
    assert failed.get("failure_code") == (detail if category == "auth" else None)
    assert "detail" not in failed
    output = capsys.readouterr().out
    if category == "auth":
        diagnostic = json.loads(output)
        assert diagnostic["stage"] == ("provider_admission" if detail.startswith("provider_") else "google_auth")
        assert diagnostic["execution_id"] == record["execution_id"]
        assert diagnostic["detail"] == detail
    else:
        assert not output

    select(owners[0])
    leader = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert leader["status"] == "failed" and leader.get("failure_category") == category
    assert "detail" not in leader
    assert "failure_code" not in leader
    desktop = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"}).json
    item = next(item for item in desktop["cloud_events"] if item["id"] == leader["id"])
    assert item.get("failure_category") == category
    technical = detail in ("media_start_failed", "media_stalled", "meeting_connection_lost", "join_not_available") or (
        isinstance(detail, str) and detail.startswith("google_auth_"))
    can_continue = technical or category in {"lobby_denied", "lobby_timeout"}
    if category:
        assert item["failed_at"] == failed["failed_at"]
        assert leader["local_fallback_allowed"] is item["local_fallback_allowed"] is can_continue
    continuation = "/calendar/desktop/" + leader["id"] + "/continue"
    attempt = {"action": "begin", "claim_id": str(uuid.uuid4()), "participant_consent_attested": True}
    assert post(client, continuation, {**attempt, "participant_consent_attested": False}).status_code == 400
    assert post(client, continuation, attempt).status_code == (200 if can_continue else 409)
    if can_continue:
        assert post(client, continuation, {**attempt, "action":"release", "stop_reason":"user_stopped"}).status_code == 200
    select(owners[1])
    follower = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert follower["status"] == "failed"
    assert follower["detail"] == "Meeting capture could not be completed for this invitation."
    assert "failure_category" not in follower and "local_fallback_allowed" not in follower
    shared = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"}).json["cloud_events"][0]
    assert shared["status"] == "failed" and "failure_category" not in shared and "local_fallback_allowed" not in shared
    assert len(launches) == 1


@pytest.mark.parametrize("failure", ["record_creation", "payload_upload", "cloud_run_403"])
def test_shared_capture_follower_sees_known_launch_failure(setup, monkeypatch, failure):
    import calendar_runtime as runtime
    from google.cloud import storage
    from types import SimpleNamespace
    owners, _, select, dispatch, launches = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    original_cas = store.cas
    if failure == "record_creation":
        def reject_record(key, value, generation, **kwargs):
            if key.startswith("executions/"):
                raise RuntimeError("Private execution storage rejection")
            return original_cas(key, value, generation, **kwargs)
        monkeypatch.setattr(store, "cas", reject_record)
    elif failure == "payload_upload":
        def reject_upload(*args, **kwargs):
            raise RuntimeError("Private payload upload rejection")
        monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(bucket=lambda _: SimpleNamespace(
            blob=lambda _: SimpleNamespace(upload_from_string=reject_upload))))
    else:
        def reject_run(*args, **kwargs):
            launches.append(kwargs)
            def raise_for_status():
                raise RuntimeError("Private Cloud Run rejection")
            return SimpleNamespace(status_code=403, raise_for_status=raise_for_status)
        monkeypatch.setattr(runtime, "cloud_session", lambda: SimpleNamespace(post=reject_run))
    assert dispatch(owners[0]) == "failed"
    assert dispatch(owners[1]) == "requesting_entry"
    select(owners[1])
    public = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert public["status"] == "failed"
    assert public["detail"] == "Meeting capture could not be completed for this invitation."
    assert all(field not in public for field in ["notion_url", "video_available", "transcript_available", "shared_claim", "execution_id"])
    assert "Private" not in json.dumps(public) and "owner_hash" not in public
    for owner in owners:
        dispatch(owner)
    assert len(launches) == (1 if failure == "cloud_run_403" else 0)
    assert len([key for key in store.data if key.startswith("sharedcapture/")]) == 1


@pytest.mark.parametrize("failure", ["transport", "cloud_run_503"])
@pytest.mark.parametrize("missing_record", [False, True])
def test_shared_capture_follower_keeps_uncertain_launch_pending(setup, monkeypatch, failure, missing_record):
    import calendar_runtime as runtime
    from types import SimpleNamespace
    owners, _, select, dispatch, launches = shared_calendar(setup, monkeypatch, uncertain=True)
    client, store, _, _, _ = setup
    if failure == "cloud_run_503":
        def unavailable(*args, **kwargs):
            launches.append(kwargs)
            return SimpleNamespace(status_code=503)
        monkeypatch.setattr(runtime, "cloud_session", lambda: SimpleNamespace(post=unavailable))
    assert dispatch(owners[0]) == "requesting_entry"
    if missing_record:
        key = next(key for key in store.data if key.startswith("executions/"))
        store.data.pop(key)
    for owner in owners:
        assert dispatch(owner) == "requesting_entry"
        assert dispatch(owner) == "requesting_entry"
    select(owners[1])
    public = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert public["status"] == "requesting_entry"
    assert public["detail"] == "Meeting capture is pending for this invitation."
    assert len(launches) == 1


def test_shared_capture_cas_race_cannot_submit_two_jobs(setup, monkeypatch):
    owners, _, _, dispatch, launches = shared_calendar(setup, monkeypatch)
    _, store, _, _, _ = setup
    original = store.cas
    raced = []
    def race(key, value, generation, **kwargs):
        if key.startswith("sharedcapture/") and not raced:
            raced.append(True)
            dispatch(owners[1])
        return original(key, value, generation, **kwargs)
    monkeypatch.setattr(store, "cas", race)
    dispatch(owners[0])
    assert raced and len(launches) == 1


def test_shared_capture_claim_committed_before_timeout_still_launches_once(setup, monkeypatch):
    owners, _, _, dispatch, launches = shared_calendar(setup, monkeypatch)
    _, store, _, _, _ = setup
    original = store.cas
    timed_out = []
    def committed_timeout(key, value, generation, **kwargs):
        result = original(key, value, generation, **kwargs)
        if key.startswith("sharedcapture/") and not timed_out:
            timed_out.append(True)
            raise TimeoutError("Claim committed, response lost")
        return result
    monkeypatch.setattr(store, "cas", committed_timeout)
    for owner in owners: dispatch(owner)
    assert timed_out and len(launches) == 1


@pytest.mark.parametrize("status,processing,notion,detail", [
    ("requesting_entry", "", "pending", "Meeting capture is pending for this invitation."),
    ("awaiting_admission", "", "pending", "Meeting capture is awaiting admission for this invitation."),
    ("completed", "processing", "pending", "Meeting capture is complete for this invitation. Notes are being prepared."),
    ("completed", "no_speech", "no_speech", "No meeting speech was captured for this invitation."),
    ("completed", "review_required", "review_required", "Meeting notes for this invitation require review."),
    ("completed", "transcript_too_long", "transcript_too_long", "Meeting transcript for this invitation exceeds the summary limit."),
    ("completed", "delivered", "delivered", f"Meeting notes for this invitation are available in {NOTES_LOCATION}."),
])
def test_shared_capture_follower_detail_matches_capture_and_notes_state(setup, monkeypatch, status, processing, notion, detail):
    owners, _, select, dispatch, _ = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    for owner in owners[:2]: dispatch(owner)
    key = next(key for key in store.data if key.startswith("executions/"))
    record, generation = store.load(key)
    record.update(status=status, processing_status=processing, notion_status=notion)
    store.cas(key, record, generation)
    select(owners[1])
    public = client.get("/calendar/settings", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert public["status"] == status and public["notion_status"] == notion
    assert public["detail"] == detail and "processing_status" not in public


@pytest.mark.parametrize("change", ["revoked", "unapproved", "roster_changed", "uid_changed"])
def test_shared_capture_requires_fresh_approved_calendar_before_claim(setup, monkeypatch, change):
    owners, events, select, dispatch, launches = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    select(owners[0])
    if change == "revoked":
        assert post(client, "/calendar/disconnect", {}).status_code == 200
    elif change == "unapproved":
        assert post(client, "/calendar/settings", {"consent_mode": "ask"}).status_code == 200
    else:
        key = "calendar/" + hashlib.sha256(owners[0].encode()).hexdigest()
        state, generation = store.load(key)
        saved = state["events"][events[owners[0]]]
        if change == "roster_changed": saved["participant_roster"] = ["stale@example.com"]
        else: saved["ical_uid"] = "stale@example.com"
        store.cas(key, state, generation)
    dispatch(owners[0])
    assert not launches and not any(key.startswith("sharedcapture/") for key in store.data)


@pytest.mark.parametrize("pilot,title,url", [("teams", "teams", "https://teams.microsoft.com/meet/123456789?p=private"),
    ("google_meet", "meet", "https://meet.google.com/abc-defg-hij")])
def test_hybrid_desktop_feed_splits_exact_occurrences_and_rejects_cloud_state_before_mutation(setup, monkeypatch, pilot, title, url):
    client, store, claims, calls, _ = setup
    connected, _ = hybrid_calendar(setup, monkeypatch, pilot)
    assert connected.json["capabilities"]["cloud_providers"] == [pilot]
    assert connected.json["capabilities"]["bot"] is True
    assert {e["title"]: e["capture_provider"] for e in connected.json["events"]} == {
        name: "cloud" if name == title else "desktop" for name in ("teams", "meet", "zoom")}
    response = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"})
    assert {e["title"] for e in response.json["events"]} == ({"teams", "meet", "zoom"} - {title})
    assert response.json["cloud_providers"] == [pilot]
    cloud = response.json["cloud_events"]
    assert len(cloud) == 1 and cloud[0]["join_url"] == url
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    before = store.load(key)
    for item in response.json["events"] + cloud:
        assert item["end"] == before[0]["events"][item["id"]]["end"]
    assert post(client, f"/calendar/desktop/{cloud[0]['id']}/state", {
        "state": "joined", "participant_consent_attested": True}).status_code == 400
    assert store.load(key) == before and calls == []
    monkeypatch.setenv("MEETING_CLOUD_OWNER_EMAILS", "other@example.com")
    response = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"})
    assert response.json["cloud_providers"] == [] and response.json["cloud_events"] == []
    assert len(response.json["events"]) == 3


def test_desktop_opt_in_reserves_unclaimed_meeting_without_enabling_cloud(setup, monkeypatch):
    client, store, claims, calls, _ = setup
    connected, _ = hybrid_calendar(setup, monkeypatch, "teams,google_meet")
    auth = {"Authorization": "Bearer firebase"}
    feed = lambda: client.get("/calendar/desktop?local_entry=1", headers=auth).json
    assert feed()["calendar_ids"] == ["primary"]
    items = {event["title"]: event for event in feed()["events"]}
    assert {name for name, event in items.items() if event.get("desktop_entry_required")} == {"teams", "meet"}
    event = items["meet"]
    path = "/calendar/desktop/" + event["id"] + "/state"
    entry = path.replace("/state", "/entry")
    first = str(uuid.uuid4())
    second = str(uuid.uuid4())
    def claim(action, claim_id):
        return post(client, entry, {"action": action, "claim_id": claim_id, "recording_enabled_by_user": True})
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    before = store.load(key)
    assert claim("reserve", first).status_code == 200
    assert claim("reserve", second).status_code == 409
    assert store.load(key) == before
    assert claim("release", first).status_code == 200
    assert claim("reserve", second).status_code == 200
    assert store.load(key) == before
    assert claim("begin", second).status_code == 200
    body = {"state": "joined", "entry_id": second, "recording_enabled_by_user": True}
    assert post(client, path, body).status_code == 200
    assert post(client, path, {**body, "entry_id": first}).status_code == 409
    assert post(client, path, {"state": "joined", "participant_consent_attested": True}).status_code == 400
    legacy = client.get("/calendar/desktop", headers=auth).json
    assert event["id"] in {item["id"] for item in legacy["cloud_events"]}
    post(client, "/calendar/browser", {"meeting_url": event["join_url"], "participant_consent_attested": True})
    assert not calls
    assert post(client, "/calendar/settings", {"consent_mode": "approved", "participant_consent_attested": True,
                "scope_revision": connected.json["config"]["scope_revision"]}).status_code == 200
    assert items["teams"]["id"] in {item["id"] for item in feed()["cloud_events"]}
    assert post(client, "/calendar/desktop/" + items["teams"]["id"] + "/state", body).status_code == 409
    assert not calls


@pytest.mark.parametrize("release", ["release", "expire"])
def test_hybrid_lease_prevents_other_recorders_then_allows_cloud_retry(setup, monkeypatch, release):
    import calendar_runtime as runtime
    client, store, _, _, _ = setup
    owners, events, select, dispatch, launches = shared_calendar(setup, monkeypatch)
    first, second, cloud = owners
    for owner in (first, second):
        select(owner)
        assert post(client, "/calendar/settings", {"consent_mode": "ask"}).status_code == 200
    def claim(owner, action, claim_id):
        select(owner)
        return post(client, "/calendar/desktop/" + events[owner] + "/entry",
                    {"action": action, "claim_id": claim_id, "recording_enabled_by_user": True})
    ids = [str(uuid.uuid4()), str(uuid.uuid4())]
    key = "calendar/" + runtime.digest(second)
    untouched = store.load(key)
    assert claim(first, "reserve", ids[0]).status_code == 200
    assert claim(second, "reserve", ids[1]).status_code == 409
    assert store.load(key) == untouched
    with pytest.raises(runtime.CalendarProviderError):
        dispatch(cloud)
    assert not launches
    if release == "release":
        assert claim(first, "release", ids[0]).status_code == 200
    else:
        key = next(k for k in store.data if k.startswith("sharedcapture/"))
        record, generation = store.load(key)
        record["expires_at"] = 0
        store.cas(key, record, generation)
        assert claim(first, "begin", ids[0]).status_code == 409
    dispatch(cloud)
    assert len(launches) == 1
    assert claim(first, "reserve", str(uuid.uuid4())).status_code == 409


@pytest.fixture
def mixed_calendar_copies(setup, monkeypatch):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    owners, _, select, _, launches = shared_calendar(setup, monkeypatch)
    owner = owners[0]
    select(owner)
    factory = runtime.GoogleCalendarFactory()
    missing_uid = {"shared"}
    class Calendar:
        list_calendars = staticmethod(available_calendars)
        def list_events(self, calendar, *args):
            event = dict(factory(owner).list_events(calendar, *args)[0])
            if calendar in missing_uid:
                event.pop("iCalUID")
            return [event]
    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: lambda *_: Calendar())
    result = post(client, "/calendar/connect", {"calendar_ids": ["primary", "shared"]})
    events = {event["calendar_id"]: event for event in result.json["events"]}
    def claim(calendar, action, claim_id):
        return post(client, "/calendar/desktop/" + events[calendar]["id"] + "/entry",
                    {"action": action, "claim_id": claim_id, "recording_enabled_by_user": True})
    return client, store, claims, events, missing_uid, claim, launches


@pytest.mark.parametrize("first,second", [("primary", "shared"), ("shared", "primary")])
def test_mixed_calendar_copies_use_one_owner_lease(mixed_calendar_copies, first, second):
    import calendar_runtime as runtime
    client, store, claims, events, _, claim, launches = mixed_calendar_copies
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    owner = claims["email"]
    key = "calendar/" + runtime.digest(owner)
    unchanged = store.load(key)
    assert claim(first, "reserve", a).status_code == 200
    assert claim(second, "reserve", b).status_code == 409
    assert store.load(key) == unchanged
    assert claim(first, "release", a).status_code == 200
    assert claim(second, "reserve", b).status_code == 200
    assert claim(second, "begin", b).status_code == 200
    # Exercise cloud dispatch after its calendar reread, before Mac joined-state metadata arrives.
    config = unchanged[0]["config"]
    assert post(client, "/calendar/settings", {"consent_mode": "approved", "participant_consent_attested": True,
                "scope_revision": config["scope_revision"]}).status_code == 200
    core = runtime.CalendarMeetings(store, runtime.GoogleCalendarFactory(), runtime.CloudTasks(), RealBotDispatcher(store))
    other = unchanged[0]["events"][events[first]["id"]]
    with pytest.raises(runtime.CalendarProviderError):
        core.dispatch_callback(claims, other["id"], other["occurrence_start"])
    assert not launches
    retained = store.load(key)[0]["events"][events[second]["id"]]
    assert retained["status"] != "cancelled" and retained["join_url"]


@pytest.mark.parametrize("first,second", [("primary", "shared"), ("shared", "primary")])
def test_new_calendar_copy_cannot_join_after_cloud_started(mixed_calendar_copies, first, second):
    import calendar_runtime as runtime
    client, store, claims, events, _, claim, launches = mixed_calendar_copies
    owner = claims["email"]
    key = "calendar/" + runtime.digest(owner)
    state, generation = store.load(key)
    # The other selected calendar copy is only discovered on a subsequent sync.
    del state["events"][events[second]["id"]]
    store.cas(key, state, generation)
    assert post(client, "/calendar/settings", {"consent_mode": "approved", "participant_consent_attested": True,
                "scope_revision": state["config"]["scope_revision"]}).status_code == 200
    core = runtime.CalendarMeetings(store, runtime.GoogleCalendarFactory(), runtime.CloudTasks(), RealBotDispatcher(store))
    first_event = state["events"][events[first]["id"]]
    core.dispatch_callback(claims, first_event["id"], first_event["occurrence_start"])
    assert len(launches) == 1
    assert post(client, "/calendar/settings", {"consent_mode": "ask"}).status_code == 200
    assert post(client, "/calendar/sync", {}).status_code == 200
    before = store.load(key)
    assert before[0]["events"][events[second]["id"]]["status"] == "scheduled"
    assert claim(second, "reserve", str(uuid.uuid4())).status_code == 409
    assert before == store.load(key)


@pytest.mark.parametrize("start_with_uid", [True, False])
def test_entry_metadata_change_cannot_move_a_live_lease(mixed_calendar_copies, start_with_uid):
    client, _, _, _, missing, claim, _ = mixed_calendar_copies
    target = "primary" if start_with_uid else "shared"
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    assert claim(target, "reserve", a).status_code == 200
    if start_with_uid:
        missing.add(target)
    else:
        missing.remove(target)
    assert post(client, "/calendar/sync", {}).status_code == 200
    assert claim(target, "reserve", b).status_code == 409
    assert claim(target, "begin", a).status_code == 409
    assert claim(target, "release", a).status_code == 200
    assert claim(target, "reserve", b).status_code == 200


def test_hybrid_browser_reuses_calendar_occurrence_and_does_not_create_second_attempt(setup, monkeypatch):
    client, store, claims, calls, _ = setup
    connected, _ = hybrid_calendar(setup, monkeypatch)
    teams = next(e for e in connected.json["events"] if e["title"] == "teams")
    body = {"meeting_url": "https://teams.microsoft.com/meet/123456789?p=private", "participant_consent_attested": True}
    first = post(client, "/calendar/browser", body)
    assert first.status_code == 200 and first.json == {"id": teams["id"], "status": "requesting_entry"}
    assert post(client, "/calendar/browser", body).json == first.json
    assert len(calls) == 1 and calls[0][1]["attendees"] == []
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    assert len(store.load(key)[0]["events"]) == 3


@pytest.mark.parametrize("url", ["https://teams.microsoft.com/meet/999999999", "https://meet.google.com/abc-defg-hij",
                                  "https://teams.microsoft.com.evil.test/meet/123456789",
                                  "https://teams.microsoft.com/meet/not-a-meeting"])
def test_hybrid_browser_unknown_or_desktop_route_never_reserves(setup, monkeypatch, url):
    client, store, claims, calls, _ = setup
    hybrid_calendar(setup, monkeypatch)
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    before = store.load(key)
    assert post(client, "/calendar/browser", {"meeting_url": url, "participant_consent_attested": True}).status_code == 400
    assert store.load(key) == before and calls == []


def test_hybrid_browser_cancellation_wins_and_revoked_owner_capability_does_not_mutate(setup, monkeypatch):
    client, store, claims, calls, _ = setup
    _, items = hybrid_calendar(setup, monkeypatch)
    teams = items.pop(0)
    body = {"meeting_url": teams["hangoutLink"], "participant_consent_attested": True}
    assert post(client, "/calendar/browser", body).status_code == 400
    assert calls == []
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    before = store.load(key)
    monkeypatch.setenv("MEETING_CLOUD_OWNER_EMAILS", "other@example.com")
    assert post(client, "/calendar/browser", body).status_code == 503
    assert store.load(key) == before


@pytest.mark.parametrize("same_roster", [False, True])
def test_browser_collapses_only_identical_eligible_calendar_copies(setup, monkeypatch, same_roster):
    import calendar_runtime as runtime
    client, _, _, calls, _ = setup
    _, items = hybrid_calendar(setup, monkeypatch)
    teams = dict(items[0], iCalUID="same-invitation@example.com")
    shared = dict(teams, id="shared-copy")
    if not same_roster:
        shared["attendees"] = [{"email": "another@example.com"}]
    calendar = SimpleNamespace(list_calendars=available_calendars,
                               list_events=lambda calendar_id, *_: [teams if calendar_id == "primary" else shared])
    monkeypatch.setattr(runtime, "GoogleCalendarFactory", lambda: lambda *_: calendar)
    connected = post(client, "/calendar/connect", {"calendar_ids": ["primary", "shared"]})
    assert len([event for event in connected.json["events"] if event["title"] == "teams"]) == 2
    body = {"meeting_url": teams["hangoutLink"], "participant_consent_attested": True}
    response = post(client, "/calendar/browser", body)
    assert response.status_code == (200 if same_roster else 400)
    assert len(calls) == int(same_roster)


@pytest.mark.parametrize("url", ["https://teams.microsoft.com/meet/123456789", "https://evil.test/teams.microsoft.com/meet/123456789"])
def test_hybrid_dispatcher_requires_valid_server_known_occurrence_before_writes(monkeypatch, url):
    import calendar_runtime as runtime
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", "teams")
    store = FakeStore()
    event = {"id": "unrecognized", "title": "Unknown", "join_url": url}
    before = dict(store.data)
    with pytest.raises(runtime.CalendarMeetingError):
        runtime.BotDispatcher(store)("owner@example.com", event)
    assert store.data == before


def test_rearmed_cloud_task_uses_a_fresh_idempotent_name_and_callback(monkeypatch):
    import calendar_runtime as runtime
    monkeypatch.setenv("CALENDAR_TASK_QUEUE", "projects/test/locations/us-central1/queues/start")
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting.example")
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", "reel@example.com")
    submitted = []
    def post(_url, *, json, timeout):
        submitted.append(json["task"])
        return SimpleNamespace(status_code=409)
    monkeypatch.setattr(runtime, "cloud_session", lambda: SimpleNamespace(post=post))
    request = ("owner", "event", "2026-11-19T18:00:00Z")
    assert runtime.CloudTasks().schedule(*request) != runtime.CloudTasks().schedule(*request, "rearmed")
    # The recorder is dispatched ahead of the start so it is ready on time.
    assert {task["scheduleTime"] for task in submitted} == {"2026-11-19T17:57:00Z"}
    assert runtime.CloudTasks().schedule(*request, "rearmed") == submitted[-2]["name"]
    bodies = [json.loads(base64.b64decode(task["httpRequest"]["body"])) for task in submitted]
    assert "task_generation" not in bodies[0] and bodies[1]["task_generation"] == "rearmed"
    after_grace = datetime(2026, 11, 19, 18, 0, 45, tzinfo=UTC)
    first = runtime.CloudTasks().schedule(*request, "rearmed", desktop_retry_at=after_grace)
    assert first == runtime.CloudTasks().schedule(*request, "rearmed", desktop_retry_at=after_grace)
    assert first != submitted[1]["name"]
    assert submitted[-1]["scheduleTime"] == "2026-11-19T18:00:45Z"
    assert json.loads(base64.b64decode(submitted[-1]["httpRequest"]["body"])) == {
        "event_id": "event", "owner_hash": "owner", "start": "2026-11-19T18:00:00Z",
        "desktop_retry": True, "task_generation": "rearmed",
    }


@pytest.mark.parametrize("phase", ["reserve", "before_launch"])
def test_unshared_calendar_dispatch_stops_when_selection_changes(monkeypatch, phase):
    import calendar_runtime as runtime
    from google.cloud import storage
    monkeypatch.delenv("MEETING_CAPTURE_PROVIDER", raising=False)
    monkeypatch.delenv("REEL_MEETING_ALLOWED_DOMAIN", raising=False)
    monkeypatch.setenv("BOT_JOB_NAME", "projects/test/locations/us-central1/jobs/bot")
    monkeypatch.setenv("BOT_BUCKET", "private-test-bucket")
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting.example")
    owner, store = "owner@example.com", FakeStore()
    key, now = "calendar/" + runtime.digest(owner), datetime.now(UTC)
    event = {"id": "occurrence", "calendar_id": "primary", "title": "Meeting", "start": now.isoformat(),
             "end": (now + timedelta(minutes=30)).isoformat(), "join_url": "https://meet.google.com/abc-defg-hij",
             "attendees": [owner], "status": "dispatching", "attempted": True}
    store.cas(key, {"identity": {"owner_uid": "owner-uid"}, "config": {"enabled": True, "calendar_ids": ["primary"]},
                    "events": {event["id"]: event}}, 0)
    load, loaded = store.load, []

    def remove_selection():
        state, generation = load(key)
        state["config"]["calendar_ids"] = ["shared"]
        store.cas(key, state, generation)

    def withdraw_on_reservation(path, **kwargs):
        if path == key:
            loaded.append(path)
            if len(loaded) == 2:
                remove_selection()
        return load(path, **kwargs)

    if phase == "reserve":
        store.load = withdraw_on_reservation
    blob = SimpleNamespace(upload_from_string=lambda *_a, **_kw: remove_selection())
    bucket = SimpleNamespace(blob=lambda _path: blob)
    monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(bucket=lambda _name: bucket))
    launches = []
    monkeypatch.setattr(runtime, "cloud_session", lambda: SimpleNamespace(post=lambda *a, **kw: launches.append((a, kw))))
    with pytest.raises(runtime.CalendarMeetingError, match="revoked"):
        runtime.BotDispatcher(store)(owner, event)
    assert launches == []



@pytest.mark.parametrize("mode", ["ask", "approved"])
@pytest.mark.parametrize("calendar_copies", [False, True])
@pytest.mark.parametrize("pilot,title,url,worker_provider", [("teams", "teams", "https://teams.microsoft.com/meet/123456789?p=private", "teams"),
    ("google_meet", "meet", "https://meet.google.com/abc-defg-hij", "meet")])
def test_hybrid_browser_launches_real_dispatcher_once_for_known_occurrence(setup, monkeypatch, mode, calendar_copies, pilot, title, url, worker_provider):
    import calendar_runtime as runtime
    from google.cloud import storage
    client, store, claims, _, _ = setup
    connected, _ = hybrid_calendar(setup, monkeypatch, pilot)
    if calendar_copies:
        connected = post(client, "/calendar/connect", {"calendar_ids": ["primary", "shared"]})
        assert connected.status_code == 200
    if mode == "approved":
        assert post(client, "/calendar/settings", {"consent_mode": mode, "participant_consent_attested": True,
                    "scope_revision": connected.json["config"]["scope_revision"]}).status_code == 200
    monkeypatch.setattr(runtime, "BotDispatcher", RealBotDispatcher)
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meeting.example")
    uploads, launches = [], []
    class Blob:
        def upload_from_string(self, value, **kwargs):
            uploads.append(json.loads(value))
    class Bucket:
        def blob(self, path): return Blob()
    class StorageClient:
        def bucket(self, name): return Bucket()
    class Response:
        status_code = 200
        def raise_for_status(self): pass
        def json(self): return {"name": "operation"}
    class Session:
        def post(self, url, **kwargs):
            launches.append((url, kwargs))
            return Response()
    monkeypatch.setattr(storage, "Client", StorageClient)
    monkeypatch.setattr(runtime, "cloud_session", lambda: Session())
    body = {"meeting_url": url, "participant_consent_attested": True}
    assert post(client, "/calendar/browser", {"meeting_url": url}).status_code == 400
    assert uploads == launches == []
    if calendar_copies:
        core = runtime.CalendarMeetings(store, runtime.GoogleCalendarFactory(), runtime.CloudTasks(), RealBotDispatcher(store))
        state, _ = core._load(claims["email"])
        copies = [event for event in state["events"].values() if event["title"] == title]
        assert len(copies) == 2
        for event in copies:
            status = core.dispatch_callback(claims, event["id"], event["occurrence_start"])
            if status == "awaiting_consent":
                core.approve(claims, event["id"])
        assert core._current_status(claims["email"], copies[1]["id"]) == "cancelled"
    first = post(client, "/calendar/browser", body)
    assert first.status_code == 200 and first.json["status"] == "requesting_entry"
    assert post(client, "/calendar/browser", body).json == first.json
    assert len(uploads) == len(launches) == 1
    assert uploads[0]["provider"] == worker_provider and uploads[0]["meeting_url"] == body["meeting_url"]
    assert uploads[0]["owner_id"] == claims["sub"]
    assert launches[0][0].endswith("/jobs/bot:run")
    state, _ = store.load("calendar/" + runtime.digest(claims["email"]))
    assert state["events"][first.json["id"]]["attempted"] is True
    assert len([key for key in store.data if key.startswith("executions/")]) == 1
    monkeypatch.setenv("MEETING_CLOUD_OWNER_EMAILS", "other@example.com")
    feed = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"}).json
    assert feed["cloud_events"][0]["id"] == first.json["id"]
    assert {item["title"] for item in feed["events"]} == ({"teams", "meet", "zoom"} - {title})



def test_non_desktop_cloud_occurrence_rejects_desktop_state_before_mutation(setup):
    client, store, claims, calls, _ = setup
    connected = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json
    event_id = connected["events"][0]["id"]
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    before = store.load(key)
    assert post(client, f"/calendar/desktop/{event_id}/state", {
        "state": "joined", "participant_consent_attested": True}).status_code == 400
    assert store.load(key) == before and calls == []


@pytest.mark.parametrize("change", ["disconnect", "deselect"])
@pytest.mark.parametrize("status", ["dispatching", "requesting_entry", "recording", "failed"])
def test_live_cloud_ownership_survives_calendar_settings_changes(setup, monkeypatch, change, status):
    import calendar_runtime as runtime
    client, store, claims, calls, _ = setup
    connected, _ = hybrid_calendar(setup, monkeypatch)
    teams = next(e for e in connected.json["events"] if e["title"] == "teams")
    body = {"meeting_url": "https://teams.microsoft.com/meet/123456789?p=private",
            "participant_consent_attested": True}
    assert post(client, "/calendar/browser", body).status_code == 200
    key = "calendar/" + runtime.digest(claims["email"])
    state, generation = store.load(key)
    saved = state["events"][teams["id"]]
    saved["status"] = status
    # Capture can continue until the worker's end + five-minute deadline.
    saved["end"] = (datetime.now(UTC) - timedelta(minutes=2)).isoformat()
    if status != "dispatching":
        saved["execution_id"] = "private-owner-execution"
    local = next(e for e in state["events"].values() if e["title"] == "meet")
    local.update(status="recording", attempted=True, capture_source="desktop")
    if change == "deselect":
        state["config"]["calendar_ids"] = ["other-calendar"]
    store.cas(key, state, generation)
    if change == "disconnect":
        assert post(client, "/calendar/disconnect", {}).status_code == 200
    response = client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"})
    assert response.status_code == 200 and response.json["events"] == []
    assert [e["id"] for e in response.json["cloud_events"]] == [teams["id"]]
    projected = response.json["cloud_events"][0]
    assert projected["join_url"] == body["meeting_url"]
    authoritative_end = datetime.fromisoformat(saved["end"])
    assert datetime.fromisoformat(projected["end"]) == authoritative_end + timedelta(minutes=5)
    assert datetime.fromisoformat(projected["end"]) > datetime.now(UTC)
    assert store.load(key)[0]["events"][teams["id"]]["end"] == saved["end"]
    assert post(client, "/calendar/browser", body).status_code == 400
    assert len(calls) == 1
    assert post(client, f"/calendar/desktop/{teams['id']}/state", {
        "state": "joined", "participant_consent_attested": True}).status_code == 400

    # Retained ownership is bounded even if no final worker callback arrives.
    state, generation = store.load(key)
    state["events"][teams["id"]]["end"] = (datetime.now(UTC) - timedelta(minutes=6)).isoformat()
    store.cas(key, state, generation)
    assert client.get("/calendar/desktop", headers={"Authorization": "Bearer firebase"}).json["cloud_events"] == []


def test_google_pilot_revoked_owner_cannot_reserve_browser_attempt(setup, monkeypatch):
    client, store, claims, calls, _ = setup
    hybrid_calendar(setup, monkeypatch, "google_meet")
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    before = store.load(key)
    monkeypatch.setenv("MEETING_CLOUD_OWNER_EMAILS", "other@example.com")
    assert post(client, "/calendar/browser", {"meeting_url": "https://meet.google.com/abc-defg-hij",
        "participant_consent_attested": True}).status_code == 503
    assert store.load(key) == before and calls == []


@pytest.mark.parametrize("case", ["saved", "outage", "missing", "other_path", "revoked", "before_recording",
                                 "not_team", "public"])
def test_technical_interruption_recovers_only_saved_team_media_once(setup, monkeypatch, case):
    import calendar_runtime as runtime
    owners, _, select, dispatch, _ = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    for owner in owners[:2]:
        dispatch(owner)
    key = next(key for key in store.data if key.startswith("executions/"))
    record, generation = store.load(key)
    execution = record["execution_id"]
    prefix = "reel-meetings/bot/" + runtime.digest(record["owner_id"]) + "/" + execution + "/"
    record.update(gce_team=case != "not_team", callback_hash=runtime.digest("token"),
                  status="joined" if case == "before_recording" else "recording",
                  output_bucket="private-test-bucket", output_prefix=prefix)
    store.cas(key, record, generation)
    if case == "public":
        monkeypatch.setattr(runtime, "public_account_access", lambda: True)
    queued = []
    def schedule(self, uid):
        queued.append(uid)
        if case == "outage":
            raise TimeoutError
    monkeypatch.setattr(runtime.CloudTasks, "schedule_processing", schedule, raising=False)
    monkeypatch.setattr(runtime, "bind_captions_generation", lambda record: 111)
    uri = "gs://private-test-bucket/" + ("other/" if case == "other_path" else prefix)
    body = {"execution_id": execution, "owner_id": record["owner_id"], "sequence": 5, "status": "failed",
            "detail": "meeting_access_lost" if case == "revoked" else "meeting_connection_lost",
            "artifacts": {} if case == "missing" else {
                name: {"gcs_uri": uri + name} for name in ("system-audio.wav", "captions.json")}}
    for _ in range(2):
        assert client.post("/internal/bot/status", json=body, headers={"Authorization": "Bearer token"}).status_code == 200
    saved, _ = store.load(key)
    assert saved["status"] == "failed" and not saved.get("attendee_copy_pending")
    if case not in {"saved", "outage"}:
        assert not saved.get("recover_partial") and not queued
        return
    assert queued == [execution] and saved["recover_partial"] and saved["captions_generation"] == 111
    assert saved["processing_enqueue_needed"] is (case == "outage")
    for owner in owners[:2]:
        select(owner)
        item = client.get("/calendar/meetings", headers={"Authorization": "Bearer firebase"}).json["meetings"][0]
        assert item.get("recovery_status") == ("processing" if owner == owners[0] else None)
        assert item["status"] == "failed"


def test_partial_recovery_is_owner_only_and_repeated_requests_share_the_queue(setup, monkeypatch):
    import calendar_runtime as runtime
    owners, events, select, dispatch, launches = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    for owner in owners[:2]:
        dispatch(owner)
    key = next(key for key in store.data if key.startswith("executions/"))
    saved, generation = store.load(key)
    saved.update(status="failed", artifacts={"recording.mp4": True})
    store.cas(key, saved, generation)
    queued = []
    monkeypatch.setattr(runtime, "CloudTasks", lambda: SimpleNamespace(
        schedule_processing=lambda execution, **_: queued.append(execution)))
    headers = {"Authorization": "Bearer firebase"}

    select(owners[1])
    follower = client.get("/calendar/settings", headers=headers).json["events"][0]
    assert "recovery_available" not in follower
    assert post(client, f"/calendar/meetings/{events[owners[1]]}/recover", {}).status_code == 400

    select(owners[0])
    owner = client.get("/calendar/settings", headers=headers).json["events"][0]
    assert owner["recovery_available"] and owner["status"] == "failed"
    path = f"/calendar/meetings/{events[owners[0]]}/recover"
    assert post(client, path, {}).status_code == 202
    assert post(client, path, {}).json["status"] == "processing"
    assert queued == [saved["execution_id"]] and len(launches) == 1
    owner = client.get("/calendar/settings", headers=headers).json["events"][0]
    assert owner["recovery_status"] == "processing" and owner["status"] == "failed"


def test_join_link_is_given_only_to_the_owner_one_meeting_at_a_time(setup):
    client, store, claims, calls, tasks = setup
    post(client, "/calendar/connect", {"calendar_ids": ["primary"]})
    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    state, _ = store.load(key)
    event_id = next(iter(state["events"]))
    # The listing never carries meeting links; joining fetches one on request.
    assert "abc-defg-hij" not in json.dumps(client.get("/calendar/meetings", headers={"Authorization": "Bearer firebase"}).json)
    response = client.get(f"/calendar/meetings/{event_id}/join", headers={"Authorization": "Bearer firebase"})
    assert response.status_code == 200 and response.json["url"] == "https://meet.google.com/abc-defg-hij"
    assert response.headers["Cache-Control"] == "no-store"
    assert client.get("/calendar/meetings/" + "0" * 64 + "/join", headers={"Authorization": "Bearer firebase"}).status_code == 404
    assert client.get("/calendar/meetings/not-an-id/join", headers={"Authorization": "Bearer firebase"}).status_code == 404
    assert client.get(f"/calendar/meetings/{event_id}/join").status_code == 401
    state, generation = store.load(key)
    state["events"][event_id]["status"] = "cancelled"
    store.cas(key, state, generation)
    assert client.get(f"/calendar/meetings/{event_id}/join", headers={"Authorization": "Bearer firebase"}).status_code == 404


def test_saved_desktop_occurrence_remains_visible_with_allowlisted_stop_reason(setup, monkeypatch):
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    client, _, _, _, _ = setup
    event = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["events"][0]
    route = f"/calendar/desktop/{event['id']}/state"
    body = {"state": "completed", "recording_enabled_by_user": True}
    assert post(client, route, {**body, "stop_reason": "a private URL"}).status_code == 400
    assert post(client, route, {**body, "state": "joined", "stop_reason": "source_lost"}).status_code == 400
    assert post(client, route, {**body, "stop_reason": "source_lost"}).status_code == 200
    assert post(client, route, body).status_code == 200  # legacy replay preserves reason
    assert post(client, route, {**body, "state": "recording"}).status_code == 409
    restored = client.get("/calendar/desktop?local_entry=1", headers={"Authorization": "Bearer firebase"}).json["events"][0]
    assert restored["id"] == event["id"] and restored["status"] == "completed"
    assert restored["capture_provider"] == "desktop" and restored["stop_reason"] == "source_lost"
    assert restored["meeting_platform"] == "google_meet"
    assert restored["room_key"] == hashlib.sha256((event["id"] + "\0meet.google.com/abc-defg-hij").encode()).hexdigest()


def test_explicit_same_note_continuation_deduplicates_and_preserves_terminal_receipt(setup, monkeypatch):
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    client, _, _, calls, _ = setup
    event = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["events"][0]
    base = "/calendar/desktop/" + event["id"]
    first = {"claim_id": str(uuid.uuid4()), "action": "begin", "participant_consent_attested": True}
    second = {**first, "claim_id": str(uuid.uuid4())}
    def send(data):
        return post(client, base + "/continue", data)
    assert send(first).status_code == 409
    assert post(client, base + "/state", {"state":"completed", "recording_enabled_by_user":True, "stop_reason":"source_lost"}).status_code == 200
    assert send({**first, "participant_consent_attested": False}).status_code == 400
    assert send(first).json == send(first).json == {"status":"begun"}
    assert send(second).status_code == 409
    aborted = {**first, "claim_id": str(uuid.uuid4())}
    assert send({**aborted, "action":"release"}).json == {"status":"released"}
    assert send(aborted).status_code == 409
    end = {**first, "action":"release", "stop_reason":"user_stopped"}
    assert send(end).json == {"status":"released"}
    assert send(first).status_code == 409
    assert send(second).json == {"status":"begun"}
    assert send(end).json == {"status":"released"}  # delayed delivery cannot release second's claim
    record = client.get("/calendar/settings", headers={"Authorization":"Bearer firebase"}).json["events"][0]
    assert record["continuation_status"] == "begun" and record["status"] == "completed" and record["stop_reason"] == "source_lost"
    assert first["claim_id"] not in str(record) and not calls


def test_saved_desktop_recording_can_finish_after_calendar_end(setup, monkeypatch):
    monkeypatch.setenv("MEETING_CAPTURE_PROVIDER", "desktop")
    client, store, claims, _, _ = setup
    event_id = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["events"][0]["id"]
    path = "/calendar/desktop/" + event_id + "/state"
    def report(status):
        return post(client, path, {"state": status, "recording_enabled_by_user": True})

    key = "calendar/" + hashlib.sha256(claims["email"].encode()).hexdigest()
    assert report("recording").status_code == 200
    state, generation = store.load(key)
    state["events"][event_id]["end"] = "2020-01-01T00:00:00Z"
    store.cas(key, state, generation)
    assert report("completed").status_code == 200
    assert report("completed").status_code == 200
    assert report("recording").status_code == 400
    assert report("failed").status_code != 200


def test_notes_location_defaults_by_edition_and_follows_the_deployment_setting(monkeypatch):
    import calendar_runtime
    monkeypatch.delenv("REEL_NOTES_LOCATION_NAME", raising=False)
    assert calendar_runtime.notes_location() == NOTES_LOCATION
    monkeypatch.setenv("REEL_NOTES_LOCATION_NAME", "Team Notes")
    assert calendar_runtime.notes_location() == "Team Notes"

def test_bot_first_rejects_legacy_automatic_entry_and_late_switch(local_first_calendar, monkeypatch):
    monkeypatch.delenv("REEL_LEGACY_DESKTOP_FIRST")
    t = local_first_calendar
    t.set_mode("owner", "approved")
    assert t.ready("owner").json == {"ready": False}
    assert t.feed("owner")["events"] == []
    assert t.entry("owner", "reserve", str(uuid.uuid4())).status_code == 409
    assert t.dispatch("owner") == "requesting_entry"
    url = "/calendar/meetings/" + t.test.ids["owner"][0] + "/manual-desktop"
    assert post(t.test.client, url, {"recording_enabled_by_user": True}).status_code == 409
    assert len(t.test.calls) == 1


def test_manual_desktop_is_explicit_and_blocks_queued_bot(local_first_calendar, monkeypatch):
    monkeypatch.delenv("REEL_LEGACY_DESKTOP_FIRST")
    t = local_first_calendar
    t.set_mode("owner", "approved")
    url = "/calendar/meetings/" + t.test.ids["owner"][0] + "/manual-desktop"
    assert post(t.test.client, url, {}).status_code == 400
    assert post(t.test.client, url, {"recording_enabled_by_user": True}).status_code == 200
    t.dispatch("owner")
    assert not t.test.calls
    item = t.feed("owner")["events"][0]
    assert item["desktop_entry_required"] and item["manual_desktop"]
    assert item["status"] == "awaiting_consent"
    claim = str(uuid.uuid4())
    assert t.entry("owner", "reserve", claim, local_first=False).json == {"status": "reserved"}
    assert t.entry("owner", "begin", claim, local_first=False).json == {"status": "begun"}

def test_heartbeat_expiry_is_visible_to_attendees_and_replays_cannot_clear_it(setup, monkeypatch):
    import calendar_runtime as runtime
    owners, _, select, dispatch, _ = shared_calendar(setup, monkeypatch)
    client, store, _, _, _ = setup
    for owner in owners[:2]:
        dispatch(owner)
    key = next(key for key in store.data if key.startswith("executions/"))
    record, generation = store.load(key)
    record.update(callback_hash=runtime.digest("token"))
    store.cas(key, record, generation)
    body = {"execution_id": record["execution_id"], "owner_id": record["owner_id"],
            "status": "recording", "sequence": 1, "heartbeat_enabled": True}
    def notify():
        assert client.post("/internal/bot/status", json=body, headers={"Authorization": "Bearer token"}).status_code == 200
    notify()
    record, generation = store.load(key)
    record["heartbeat_at"] -= 91
    store.cas(key, record, generation)
    notify()
    for sequence in (1, 2):
        for owner in owners[:2]:
            select(owner)
            for path, field in (("meetings", "meetings"), ("desktop", "cloud_events")):
                item = client.get("/calendar/" + path, headers={"Authorization": "Bearer firebase"}).json[field][0]
                assert item["status"] == "recording" and "heartbeat_at" not in item
                assert item.get("capture_stale", False) is (sequence == 1)
                assert item.get("audio_warning") == ("prolonged_silence" if sequence == 2 else None)
        if sequence == 1:
            body.update(sequence=2, audio_warning="prolonged_silence")
            notify()


def test_silence_warning_is_visible_and_clears_on_audio(setup):
    client, store, claims, _, _ = setup
    event = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["events"][0]
    execution, token = str(uuid.uuid4()), "x" * 64
    store.cas("executions/" + execution, {"execution_id": execution, "owner_id": claims["sub"],
        "owner_email": claims["email"], "event_id": event["id"], "callback_hash": hashlib.sha256(token.encode()).hexdigest(),
        "created_at": datetime.now(UTC).isoformat(), "status": "recording"}, 0)
    for sequence, warning in enumerate(("prolonged_silence", None), start=1):
        body = {"execution_id": execution, "owner_id": claims["sub"], "status": "recording",
                "sequence": sequence, "audio_warning": warning}
        assert client.post("/internal/bot/status", json=body, headers={"Authorization": "Bearer " + token}).status_code == 200
        item = client.get("/calendar/meetings", headers={"Authorization": "Bearer firebase"}).json["meetings"][0]
        assert item["status"] == "recording" and item.get("audio_warning") == warning


@pytest.mark.parametrize("requested,missing", [(True, True), (False, False)])
def test_completed_audio_only_meeting_reports_missing_requested_video(setup, requested, missing):
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    event = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["events"][0]
    key = "calendar/" + runtime.digest(claims["email"])
    state, generation = store.load(key)
    state["events"][event["id"]].update(status="completed", execution_id="saved")
    store.cas(key, state, generation)
    store.cas("executions/saved", {"event_id": event["id"], "owner_id": claims["sub"], "status": "completed",
              "capture_video": requested, "audio_generation": 18, "artifacts": {"system-audio.wav": True}}, 0)
    item = client.get("/calendar/meetings", headers={"Authorization": "Bearer firebase"}).json["meetings"][0]
    assert item["audio_available"] and not item["video_available"]
    assert item.get("video_missing", False) is missing


def test_owner_audio_playback_uses_original_occurrence_and_bound_generation(setup, monkeypatch):
    from unittest.mock import MagicMock
    import google.auth
    from google.cloud import storage
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    event = post(client, "/calendar/connect", {"calendar_ids": ["primary"]}).json["events"][0]
    key = "calendar/" + runtime.digest(claims["email"])
    state, generation = store.load(key)
    state["events"][event["id"]].update(status="completed", execution_id="saved", ical_uid="recurring@example.com",
                                        desktop_occurrence_start="2026-01-02T04:00:00+01:00")
    store.cas(key, state, generation)
    store.cas("executions/saved", {"event_id": event["id"], "owner_id": claims["sub"], "status": "completed",
              "audio_generation": 18, "video_generation": 42, "output_bucket": "private-test-bucket", "output_prefix": "test/",
              "artifacts": {"system-audio.wav": True, "recording.mp4": True}}, 0)
    headers = {"Authorization": "Bearer firebase"}
    item = client.get("/calendar/meetings", headers=headers).json["meetings"][0]
    assert item["audio_available"]
    assert item["note_id"] == "reel_" + runtime.digest('["calendar","recurring@example.com","2026-01-02T03:00:00Z"]')
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", "test@example.com")
    monkeypatch.setattr(google.auth, "default", lambda **kwargs: (MagicMock(), None))
    bucket = MagicMock()
    monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(bucket=lambda name: bucket))
    sign = bucket.blob.return_value.generate_signed_url
    sign.return_value = "https://example.com/synthetic"
    response = client.get("/calendar/meetings/" + event["id"] + "/artifacts/audio", headers=headers)
    assert response.json == {"url": sign.return_value, "expires_in": 300}
    assert response.headers["Cache-Control"] == "no-store"
    bucket.blob.assert_called_once_with("test/system-audio.wav")
    assert sign.call_args.kwargs["generation"] == "18"
    assert sign.call_args.kwargs["response_type"] == "audio/wav"
    assert sign.call_args.kwargs["response_disposition"].startswith("inline")
    assert item["video_available"] is True
    response = client.get("/calendar/meetings/" + event["id"] + "/artifacts/video", headers=headers)
    assert response.json == {"url": sign.return_value, "expires_in": 300}
    assert response.headers["Cache-Control"] == "no-store"
    bucket.blob.assert_called_with("test/recording.mp4")
    assert sign.call_args.kwargs["generation"] == "42"
    assert sign.call_args.kwargs["response_type"] == "video/mp4"
    assert sign.call_args.kwargs["response_disposition"].startswith("inline")


def test_bot_first_ask_mode_and_explicit_choice_cover_matching_calendar_copies(local_first_calendar):
    t = local_first_calendar
    t.test.events.append(t.test.events[0].copy())
    t.test.connect("owner")
    def feed():
        return t.test.client.get("/calendar/desktop?local_entry=1&bot_first=1",
                                 headers={"Authorization": "Bearer firebase"}).json
    original = feed()
    assert original["consent_mode"] == "ask" and not original["events"]
    assert len(original["cloud_events"]) == 2
    url = "/calendar/meetings/" + t.test.ids["owner"][0] + "/manual-desktop"
    assert post(t.test.client, url, {"recording_enabled_by_user": True}).status_code == 200
    changed = feed()
    assert not changed["cloud_events"] and len(changed["events"]) == 2
    assert all(item["manual_desktop"] and item["desktop_entry_required"] for item in changed["events"])
    assert not t.test.calls


@pytest.fixture
def pending_video(setup, monkeypatch):
    from google.cloud import storage
    from unittest.mock import Mock
    import calendar_runtime as runtime
    client, store, claims, _, _ = setup
    execution, owner = str(uuid.uuid4()), claims["sub"]
    prefix = f"reel-meetings/bot/{runtime.digest(owner)}/{execution}/"
    key = "executions/" + execution
    record = {"execution_id": execution, "owner_id": owner, "owner_email": claims["email"],
              "event_id": "event", "captions_generation": 0, "created_at": datetime.now(UTC).isoformat(),
              "provider": "meet", "gce_team": True, "gce_pilot": True, "capture_video": True,
              "callback_hash": runtime.digest("token"), "output_bucket": "private-test-bucket", "output_prefix": prefix,
              "status": "completed", "sequence": 5, "audio_generation": 12, "processing_status": "delivered",
              "artifacts": {"system-audio.wav": True, "transcript.txt": True}}
    store.cas(key, record, 0)
    video = Mock(generation=42, size=5, content_type="video/mp4",
                 md5_hash=base64.b64encode(hashlib.md5(b"video").digest()).decode())
    bucket = Mock()
    bucket.blob.return_value = video
    monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(bucket=lambda name: bucket))
    body = {"execution_id": execution, "owner_id": owner, "size_bytes": 5, "md5": video.md5_hash}
    return client, store, key, record, video, body


def test_recovery_receipt_pins_video_without_replaying_notes(pending_video):
    client, store, key, record, video, body = pending_video
    headers = {"Authorization": "Bearer token"}
    identity = {field: body[field] for field in ("execution_id", "owner_id")}
    assert client.post("/internal/bot/video/authorize", json=identity, headers=headers).status_code == 204
    assert store.load(key) == (record, 1)
    video.reload.assert_not_called()
    for _ in range(2):
        assert client.post("/internal/bot/video", json=body, headers=headers).status_code == 204
    saved, generation = store.load(key)
    assert generation == 2
    assert saved == {**record, "video_generation": 42, "artifacts": {**record["artifacts"], "recording.mp4": True}}
    video.generation = 43
    assert client.post("/internal/bot/video", json=body, headers=headers).status_code == 409
    assert store.load(key) == (saved, generation)


@pytest.mark.parametrize("changes", [
    {"capture_video": False}, {"provider": "zoom"}, {"gce_team": False}, {"output_prefix": "other/"},
    {"output_bucket": "other"}, {"status": "recording"}, {"status": "failed"},
    {"created_at": (datetime.now(UTC) - timedelta(hours=30)).isoformat()},
])
def test_recovery_rejects_unapproved_or_ineligible_capture(pending_video, changes):
    client, store, key, record, video, body = pending_video
    store.cas(key, {**record, **changes}, 1)
    for path in ("/internal/bot/video/authorize", "/internal/bot/video"):
        assert client.post(path, json=body, headers={"Authorization": "Bearer token"}).status_code == 403
    video.reload.assert_not_called()


def test_recovery_rejects_wrong_owner_token_or_file(pending_video):
    client, store, key, record, video, body = pending_video
    for changes, token, expected in [({"owner_id": "other"}, "token", 403), ({}, "other", 403),
                                    ({"md5": "A" * 22 + "=="}, "token", 409), ({"size_bytes": 4}, "token", 409),
                                    ({"size_bytes": True}, "token", 400)]:
        response = client.post("/internal/bot/video", json={**body, **changes},
                               headers={"Authorization": "Bearer " + token})
        assert response.status_code == expected
    assert store.load(key) == (record, 1)


def test_video_lookup_failure_keeps_audio_and_sweep_repairs_generation(pending_video, monkeypatch):
    import calendar_runtime as runtime
    client, store, key, record, video, body = pending_video
    video.reload.side_effect = [TimeoutError(), None]
    callback = {"execution_id": record["execution_id"], "owner_id": record["owner_id"],
                "sequence": 5, "status": "completed", "artifacts": {
                    name: {"gcs_uri": "gs://private-test-bucket/" + record["output_prefix"] + name}
                    for name in ("system-audio.wav", "recording.mp4")}}
    assert client.post("/internal/bot/status", json=callback, headers={"Authorization": "Bearer token"}).status_code == 200
    current, _ = store.load(key)
    assert current["video_lookup_pending"] and current["artifacts"] == record["artifacts"]
    store.prefix = ""
    store.bucket = SimpleNamespace(list_blobs=lambda **kwargs: [SimpleNamespace(name=key + ".json")])
    assert runtime.reconcile_processing(store, SimpleNamespace(), clock=lambda: 0) == (0, 0)
    saved, _ = store.load(key)
    assert saved["video_generation"] == 42 and saved["artifacts"]["recording.mp4"] is True
    assert "video_lookup_pending" not in saved
    assert saved["processing_status"] == "delivered"


def test_video_recovery_cannot_authorize_deleted_execution(pending_video):
    client, store, key, _, video, body = pending_video
    store.remove_private(key)
    assert client.post("/internal/bot/video/authorize", json=body, headers={"Authorization": "Bearer token"}).status_code == 403
    video.reload.assert_not_called()
    assert store.load(key) == (None, 0)


def test_organizer_opt_out_overrides_approved_shared_leader(setup, monkeypatch):
    import calendar_runtime as runtime
    owners, events, _, _, _ = shared_calendar(setup, monkeypatch, pilot="google_meet")
    _, store, _, _, _ = setup
    monkeypatch.setenv("BOT_GCE_TEAM_ENABLED", "1")
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "example.com")
    monkeypatch.setenv("REEL_MEETING_ALLOWED_DOMAIN", "example.com")
    organizer, leader = owners[:2]
    key = "calendar/" + runtime.digest(organizer)
    state, generation = store.load(key)
    guest, _ = store.load("calendar/" + runtime.digest(leader))
    event, config = guest["events"][events[leader]], guest["config"]
    monkeypatch.setenv("MEET_VIDEO_SCOPES", runtime.video_approval_key(leader, config))
    assert runtime.video_approved(leader, config, event)
    assert runtime.capture_meet_video(store, leader, config, event)
    original = state["events"][events[organizer]]
    assert runtime.shared_cloud_capture_key(original) == runtime.shared_cloud_capture_key(event)
    original["video_disabled"] = True
    store.cas(key, state, generation)
    assert not runtime.capture_meet_video(store, leader, config, event)
    assert runtime.capture_meet_video(store, leader, config, {**event, "ical_uid": "different"})
