import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from google.cloud import storage

import calendar_runtime as runtime
from app import create_app
from test_app import FakeStore


@pytest.fixture
def pilot(monkeypatch):
    owner = "owner@example.com"
    instance = "projects/pilot-synthetic/zones/us-central1-a/instances/meet-pilot"
    monkeypatch.setenv("BOT_GCE_PILOT_OWNER_EMAILS", owner)
    monkeypatch.delenv("BOT_GCE_TEAM_ENABLED", raising=False)
    monkeypatch.delenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE", raising=False)
    monkeypatch.setenv("BOT_GCE_PILOT_EVENT_IDS", "test-meet,second-test-meet")
    monkeypatch.setenv("BOT_GCE_PILOT_INSTANCE", instance)
    monkeypatch.setenv("BOT_GCE_PILOT_BUCKET", "private-queue")
    monkeypatch.setenv("BOT_BUCKET", "private-payload")
    monkeypatch.setenv("BOT_JOB_NAME", "projects/pilot-synthetic/locations/us-central1/jobs/old")
    monkeypatch.setenv("MEETING_SERVICE_URL", "https://meetings.example")
    monkeypatch.setenv("MEETING_CLOUD_PROVIDERS", "google_meet,teams")
    current = datetime.now(UTC)
    store = FakeStore()
    event = {"id": "test-meet", "title": "Synthetic", "start": current.isoformat(),
             "end": (current + timedelta(minutes=10)).isoformat(),
             "calendar_id": "primary", "join_url": "https://meet.google.com/abc-defg-hij",
             "ical_uid": "qa", "organizer_email": owner, "participant_roster": [owner, "other@example.com"],
             "attendees": [owner], "attempted": True, "status": "dispatching",
             "automatic_approval_scope": "qa-scope"}
    config = {"enabled": True, "calendar_ids": ["primary"], "scope_revision": "qa-scope", "consent_mode": "approved"}

    def save(who, uid, occurrence):
        key = "calendar/" + runtime.digest(who)
        store.cas(key, {"identity": {"owner_uid": uid}, "config": config,
                        "events": {occurrence["id"]: occurrence}}, 0)
        return key

    key = save(owner, "synthetic-uid", event)
    calls = []
    claimed = set()

    class Bucket:
        def __init__(self, bucket):
            self.bucket = bucket

        def blob(self, path):
            def write(body, *, if_generation_match, **kwargs):
                assert if_generation_match == 0
                calls.append((self.bucket, path, json.loads(body)))
            return SimpleNamespace(upload_from_string=write, exists=lambda **kwargs: path in claimed)

        def list_blobs(self, *, prefix, start_offset, max_results, **kwargs):
            names = sorted(name for bucket, name, *_ in calls
                           if bucket == self.bucket and name.startswith(prefix) and name >= start_offset)
            return [SimpleNamespace(name=name) for name in names[:max_results]]

    class Session:
        status = "TERMINATED"
        start_code = 200
        statuses = {}

        def get(self, url, **kwargs):
            calls.append(("get", url))
            return SimpleNamespace(raise_for_status=lambda: None, json=lambda: {"status": self.statuses.get(url, self.status)})

        def post(self, url, **kwargs):
            calls.append(("post", url, kwargs))
            def raise_for_status():
                if self.start_code >= 400:
                    raise RuntimeError("start denied")
            return SimpleNamespace(status_code=self.start_code, raise_for_status=raise_for_status,
                                   json=lambda: {"name": "operations/legacy-test"})

    session = Session()
    monkeypatch.setattr(runtime, "cloud_session", lambda: session)
    monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(bucket=Bucket))
    return SimpleNamespace(owner=owner, instance=instance, key=key, event=event, store=store, calls=calls, claimed=claimed,
                           session=session, save=save, dispatch=runtime.BotDispatcher(store))


@pytest.mark.parametrize("start_code", [200, 409, 503])
def test_pilot_targets_only_configured_host_and_writes_metadata_marker(pilot, start_code):
    pilot.session.start_code = start_code
    assert pilot.dispatch(pilot.owner, pilot.event)["status"] == "requesting_entry"
    (payload_bucket, path, payload), get, start, (queue, marker, data) = pilot.calls
    execution = payload["execution_id"]
    assert payload_bucket == "private-payload"
    assert path == payload["output_prefix"] + "payload.json"
    assert payload["gce_pilot"] is True
    assert get == ("get", "https://compute.googleapis.com/compute/v1/" + pilot.instance)
    assert start[1] == get[1] + "/start"
    assert start[2] == {"params": {"requestId": execution}, "timeout": 8}
    assert (queue, marker) == ("private-queue", "ready/" + execution + ".json")
    assert data == {"execution_id": execution, "owner_hash": runtime.digest(payload["owner_id"]),
                    "entry_deadline": pilot.event["end"]}


def test_definitive_start_denial_leaves_no_ready_marker(pilot):
    pilot.session.start_code = 403
    with pytest.raises(RuntimeError, match="start denied"):
        pilot.dispatch(pilot.owner, pilot.event)
    assert [call[0] for call in pilot.calls] == ["private-payload", "get", "post"]


@pytest.mark.parametrize(("owner", "provider", "expected"), [
    ("owner@example.com", "meet", True),
    ("owner@example.com", "teams", False),
    ("other@example.com", "meet", False),
])
def test_pilot_selection_requires_both_exact_owner_and_meet(pilot, owner, provider, expected):
    assert bool(runtime.gce_pilot_target(owner, provider, pilot.event["id"])) is expected


def test_pilot_and_legacy_owner_share_one_occurrence_claim(pilot):
    other = "other@example.com"
    follower = dict(pilot.event, id="follower-test", attendees=[other])
    pilot.save(other, "follower-uid", follower)
    pilot.session.status = "RUNNING"
    pilot.dispatch(pilot.owner, pilot.event)
    pilot.dispatch(other, follower)
    assert [call[0] for call in pilot.calls] == ["private-payload", "get", "private-queue"]


@pytest.mark.parametrize("revoke", ["none", "automatic", "calendar", "scope", "target", "event_allowlist", "terminal", "expiry"])
def test_worker_entry_requires_current_execution_and_consent(pilot, monkeypatch, revoke):
    pilot.session.status = "RUNNING"
    pilot.dispatch(pilot.owner, pilot.event)
    payload = pilot.calls[0][2]
    execution = payload["execution_id"]
    record_key = "executions/" + execution

    state, generation = pilot.store.load(pilot.key)
    if revoke == "automatic":
        state["config"]["consent_mode"] = "ask"
    if revoke == "calendar":
        state["config"]["calendar_ids"] = []
    if revoke == "scope":
        state["config"]["scope_revision"] = "new-scope"
    if revoke == "terminal":
        state["events"][pilot.event["id"]]["status"] = "cancelled"
    pilot.store.cas(pilot.key, state, generation)
    if revoke == "expiry":
        record, generation = pilot.store.load(record_key)
        record["entry_deadline"] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        pilot.store.cas(record_key, record, generation)
    if revoke == "target":
        monkeypatch.setenv("BOT_GCE_PILOT_INSTANCE", pilot.instance + "-new")

    if revoke == "event_allowlist":
        monkeypatch.setenv("BOT_GCE_PILOT_EVENT_IDS", "another-synthetic-event")

    client = create_app(store=pilot.store).test_client()
    path = "/internal/bot/authorize-entry"
    body = {"execution_id": execution, "owner_id": payload["owner_id"]}
    headers = {"Authorization": "Bearer " + payload["callback_token"]}
    if revoke == "terminal":
        # A late worker callback cannot reopen a cancelled invitation.
        report = client.post("/internal/bot/status", json={**body, "status": "requesting_entry", "sequence": 1},
                             headers=headers)
        assert report.status_code == 200
        assert pilot.store.load(pilot.key)[0]["events"][pilot.event["id"]]["status"] == "cancelled"
    assert client.post(path, json=body, headers={"Authorization": "Bearer wrong-token"}).status_code == 403
    assert client.post(path, json=body, headers=headers).status_code == (204 if revoke == "none" else 403)


def test_revoking_approval_during_host_start_suppresses_marker(pilot):
    start = pilot.session.post

    def revoke_during_start(*args, **kwargs):
        response = start(*args, **kwargs)
        state, generation = pilot.store.load(pilot.key)
        state["config"]["consent_mode"] = "ask"
        pilot.store.cas(pilot.key, state, generation)
        return response

    pilot.session.post = revoke_during_start
    with pytest.raises(runtime.CalendarMeetingError, match="approval was revoked"):
        pilot.dispatch(pilot.owner, pilot.event)
    assert [call[0] for call in pilot.calls] == ["private-payload", "get", "post"]


def test_unlisted_meet_owner_starts_the_legacy_cloud_run_job(pilot):
    owner = "other@example.com"
    event = dict(pilot.event, id="legacy", organizer_email=owner, attendees=[owner])
    pilot.save(owner, "legacy-uid", event)
    pilot.dispatch(owner, event)
    assert [call[0] for call in pilot.calls] == ["private-payload", "post"]
    assert "gce_pilot" not in pilot.calls[0][2]
    assert pilot.calls[1][1].endswith("/jobs/old:run")



def test_unlisted_same_owner_occurrence_starts_legacy_cloud_run_job(pilot):
    event = dict(pilot.event, id="ordinary-team-occurrence")
    state, generation = pilot.store.load(pilot.key)
    state["events"][event["id"]] = event
    pilot.store.cas(pilot.key, state, generation)
    pilot.dispatch(pilot.owner, event)
    assert [call[0] for call in pilot.calls] == ["private-payload", "post"]
    assert pilot.calls[1][1].endswith("/jobs/old:run")


@pytest.fixture
def team(monkeypatch, pilot):
    monkeypatch.setenv("BOT_GCE_TEAM_ENABLED", "1")
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "example.com")
    monkeypatch.setenv("REEL_MEETING_ALLOWED_DOMAIN", "example.com")
    monkeypatch.delenv("REEL_ACCOUNT_ACCESS", raising=False)
    owner = "another@example.com"
    event = dict(pilot.event, id="ordinary-team-occurrence", organizer_email=owner, attendees=[owner])
    key = pilot.save(owner, "another-uid", event)
    return SimpleNamespace(**{**vars(pilot), "owner": owner, "event": event, "key": key})


@pytest.mark.parametrize(("owner", "provider", "calendar_backed", "public", "domain_enabled", "expected"), [
    ("owner@example.com", "meet", True, False, True, True),
    ("owner@sub.example.com", "meet", True, False, True, False),
    ("owner@external.example", "meet", True, False, True, False),
    ("owner@example.com", "meet", False, False, True, False),
    ("owner@example.com", "teams", True, False, True, False),
    ("owner@example.com", "meet", True, True, True, False),
    ("owner@example.com", "meet", True, False, False, False),
])
def test_team_routing_stays_within_org_meet_calendar(team, monkeypatch, owner, provider,
                                                       calendar_backed, public, domain_enabled, expected):
    if public:
        monkeypatch.setenv("REEL_ACCOUNT_ACCESS", "public")
    if not domain_enabled:
        monkeypatch.delenv("REEL_MEETING_ALLOWED_DOMAIN")
    assert bool(runtime.gce_team_target(owner, provider, calendar_backed)) is expected


def test_team_queues_ordinary_occurrence_before_start_and_rechecks_at_entry(team, monkeypatch):
    assert team.dispatch(team.owner, team.event)["status"] == "requesting_entry"
    (_, _, payload), (queue, path, marker), get, start = team.calls
    execution = payload["execution_id"]
    assert (queue, path, marker["owner_hash"]) == ("private-queue", "ready/" + execution + ".json",
                                                   runtime.digest("another-uid"))
    assert get[0] == "get" and start[0] == "post"
    assert team.store.load("executions/" + execution)[0]["gce_team"] is True
    client = create_app(store=team.store).test_client()

    def authorize():
        return client.post("/internal/bot/authorize-entry",
                           json={"execution_id": execution, "owner_id": payload["owner_id"]},
                           headers={"Authorization": "Bearer " + payload["callback_token"]})

    assert authorize().status_code == 204
    monkeypatch.delenv("BOT_GCE_TEAM_ENABLED")
    assert authorize().status_code == 403


def test_team_routing_preserves_provider_owner_allowlist(team, monkeypatch):
    monkeypatch.setenv("MEETING_GOOGLE_CLOUD_OWNER_EMAILS", "owner@example.com")
    with pytest.raises(runtime.CalendarMeetingError, match="Open Reel"):
        team.dispatch(team.owner, team.event)
    assert team.calls == []


def test_team_routing_requires_unrevoked_standing_consent(team):
    state, generation = team.store.load(team.key)
    state["config"]["consent_mode"] = "ask"
    team.store.cas(team.key, state, generation)
    with pytest.raises(runtime.CalendarMeetingError, match="approved calendar occurrence"):
        team.dispatch(team.owner, team.event)
    assert team.calls == []


def test_teams_keeps_legacy_job_on_team_rollout(team):
    changed = "https://teams.microsoft.com/meet/12345678901"
    state, generation = team.store.load(team.key)
    state["events"][team.event["id"]]["join_url"] = changed
    team.store.cas(team.key, state, generation)
    team.dispatch(team.owner, {**team.event, "join_url": changed})
    assert [call[0] for call in team.calls] == ["private-payload", "post"]
    assert team.calls[1][1].endswith("/jobs/old:run")


def test_team_reconciliation_wakes_host_after_stopping_race(team, monkeypatch):
    from google.oauth2 import id_token

    account = "scheduler@example.iam.gserviceaccount.com"
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", account)
    monkeypatch.setattr(id_token, "verify_oauth2_token",
                        lambda *args, **kwargs: {"email": account, "email_verified": True})
    monkeypatch.setattr(runtime, "reconcile_processing", lambda *args: (0, 0))
    team.store.prefix = ""
    team.store.bucket = SimpleNamespace(list_blobs=lambda **kwargs: [])
    client = create_app(store=team.store).test_client()

    def sync():
        return client.post("/internal/calendar/sync", json={}, headers={"Authorization": "Bearer internal"})

    team.session.status = "STOPPING"
    team.dispatch(team.owner, team.event)
    assert [call[0] for call in team.calls] == ["private-payload", "private-queue", "get"]
    assert sync().status_code == 200
    assert team.calls[-1][0] == "get"
    team.session.status = "TERMINATED"
    assert sync().status_code == 200
    assert team.calls[-1][0] == "post"
    assert team.calls[-1][2]["params"]["requestId"] != team.calls[0][2]["execution_id"]
    assert [call[0] for call in team.calls].count("private-queue") == 1


def test_team_start_error_leaves_marker_for_reconciliation(team):
    team.session.start_code = 403
    assert team.dispatch(team.owner, team.event)["status"] == "requesting_entry"
    assert [call[0] for call in team.calls] == ["private-payload", "private-queue", "get", "post"]
    team.session.start_code = 200
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(team.store))
    assert [call[0] for call in team.calls][-2:] == ["get", "post"]


@pytest.mark.parametrize("change", ["revoked", "claimed", "cancelled", "expired"])
def test_team_reconciliation_wakes_only_for_live_unclaimed_work(team, change):
    team.session.status = "RUNNING"
    team.dispatch(team.owner, team.event)
    team.session.status = "TERMINATED"
    payload = team.calls[0][2]
    key = "executions/" + payload["execution_id"]
    if change in {"revoked", "cancelled"}:
        state, generation = team.store.load(team.key)
        if change == "revoked":
            state["config"]["enabled"] = False
        else:
            state["events"][team.event["id"]]["status"] = "cancelled"
        team.store.cas(team.key, state, generation)
    elif change == "claimed":
        team.claimed.add(payload["output_prefix"] + "execution.lock")
    else:
        record, generation = team.store.load(key)
        record["entry_deadline"] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        team.store.cas(key, record, generation)
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(team.store))
    assert [call[0] for call in team.calls] == ["private-payload", "private-queue", "get"]
    record, _ = team.store.load(key)
    if change == "expired":
        assert record["status"] == "failed"
        assert record["failure_code"] == "meet_worker_queue_expired"
        assert team.store.load(team.key)[0]["events"][team.event["id"]]["status"] == "failed"
    else:
        assert record["status"] == "requesting_entry"


@pytest.mark.parametrize("case", ["live", "live_with_overflow", "young", "expired", "claimed", "revoked",
                                  "missing_created_at", "invalid_created_at", "pre_entry", "unknown_opening"])
def test_eligible_meet_queue_wait_warning(team, monkeypatch, caplog, case):
    team.session.status = "RUNNING"
    team.dispatch(team.owner, team.event)
    payload = team.calls[0][2]
    execution = payload["execution_id"]
    key = "executions/" + execution
    record, generation = team.store.load(key)
    now = datetime.now(UTC)

    class FixedClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return now.astimezone(tz)

    monkeypatch.setattr(runtime, "datetime", FixedClock)
    record["created_at"] = (now - timedelta(seconds=179 if case == "young" else 180)).isoformat()
    record["entry_deadline"] = (now + timedelta(seconds=0 if case == "expired" else 240)).isoformat()
    if case == "missing_created_at":
        record.pop("created_at")
    if case == "invalid_created_at":
        record["created_at"] = "invalid"
    if case in {"live", "pre_entry"}:
        record["started_at"] = (now + timedelta(seconds=21 if case == "pre_entry" else 20)).isoformat()
    if case == "unknown_opening":
        record.pop("started_at")
    team.store.cas(key, record, generation)
    if case == "claimed":
        team.claimed.add(payload["output_prefix"] + "execution.lock")
    if case == "revoked":
        state, state_generation = team.store.load(team.key)
        state["config"]["enabled"] = False
        team.store.cas(team.key, state, state_generation)
    if case == "live_with_overflow":
        monkeypatch.setenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE", team.instance + "-secondary")

    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(team.store))

    warnings = [message for message in caplog.messages if "Meet queue entry delayed" in message]
    if case in {"live", "live_with_overflow"}:
        assert warnings == [f"Meet queue entry delayed execution={execution} wait_seconds=180 "
                            f"remaining_seconds=240 overflow_configured={case == 'live_with_overflow'}"]
        assert team.store.load(key)[0]["status"] == "requesting_entry"
    else:
        assert not warnings
        if case in {"missing_created_at", "invalid_created_at"}:
            assert [call[0] for call in team.calls][-1] == "get"


@pytest.fixture
def overflow(team, monkeypatch):
    base = "https://compute.googleapis.com/compute/v1/"
    secondary = team.instance + "-overflow"
    monkeypatch.setenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE", secondary)
    team.session.statuses = {base + team.instance: "RUNNING", base + secondary: "TERMINATED"}
    team.dispatch(team.owner, team.event)
    primary = team.calls[0][2]
    client = create_app(store=team.store).test_client()

    def request(path, payload, **body):
        return client.post(path, json={"execution_id": payload["execution_id"], "owner_id": payload["owner_id"], **body},
                           headers={"Authorization": "Bearer " + payload["callback_token"]})

    def track_primary(*, authorize=True):
        team.claimed.add(primary["output_prefix"] + "execution.lock")
        # A peer can remove the queue marker after seeing this immutable claim.
        team.calls[:] = [call for call in team.calls if call[0] != "private-queue"]
        if authorize:
            assert request("/internal/bot/authorize-entry", primary).status_code == 204
        assert request("/internal/bot/status", primary, status="recording", sequence=1).status_code == 200

    def queue_second(*, shared=False, same_room=False, aged=True):
        owner = "shared@example.com" if shared else "second@example.com"
        event = dict(team.event, id="second-event", attendees=[owner],
                     join_url=(team.event["join_url"] if shared or same_room else "https://meet.google.com/xyz-abcd-efg"))
        if not shared:
            event["ical_uid"] = "distinct"
        key = team.save(owner, "second-uid", event)
        team.dispatch(owner, event)
        if shared:
            return None, key
        payload = [call[2] for call in team.calls if call[:1] == ("private-payload",)][-1]
        if aged:
            record_key = "executions/" + payload["execution_id"]
            record, generation = team.store.load(record_key)
            record["created_at"] = (datetime.now(UTC) - runtime.GCE_OVERFLOW_GRACE - timedelta(seconds=1)).isoformat()
            team.store.cas(record_key, record, generation)
        return payload, key

    return SimpleNamespace(**vars(team), primary=primary, request=request, track_primary=track_primary,
                           queue_second=queue_second, secondary_url=base + secondary)


@pytest.mark.parametrize("authorize", [True, False])
def test_overflow_wakes_for_distinct_waiting_room_after_primary_marker_is_removed(overflow, authorize):
    overflow.track_primary(authorize=authorize)
    waiting, _ = overflow.queue_second()
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    assert [call[1] for call in overflow.calls if call[0] == "post"] == [overflow.secondary_url + "/start"]
    assert len([call for call in overflow.calls if call[0] == "private-queue"]) == 1
    data = {"status": "failed", "sequence": 1, "detail": "denied"}
    assert overflow.request("/internal/bot/status", waiting, **data).status_code == 200
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    assert [call[1] for call in overflow.calls if call[0] == "post"] == [overflow.secondary_url + "/start"]


@pytest.mark.parametrize("reason", ["single", "shared", "same_room", "young", "revoked", "cancelled",
                                    "claimed", "primary_cold", "unconfigured", "same_host", "foreign_host", "denied"])
def test_overflow_never_starts_without_distinct_waiting_and_active_work(overflow, monkeypatch, reason):
    if reason == "single":
        key = "executions/" + overflow.primary["execution_id"]
        record, generation = overflow.store.load(key)
        record["created_at"] = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
        overflow.store.cas(key, record, generation)
    else:
        overflow.track_primary()
    if reason == "shared":
        overflow.queue_second(shared=True)
    elif reason != "single":
        waiting, key = overflow.queue_second(same_room=reason == "same_room", aged=reason != "young")
        if reason in {"revoked", "cancelled"}:
            state, generation = overflow.store.load(key)
            if reason == "revoked":
                state["config"]["consent_mode"] = "ask"
            else:
                state["events"]["second-event"]["status"] = "cancelled"
            overflow.store.cas(key, state, generation)
        if reason == "claimed":
            overflow.claimed.add(waiting["output_prefix"] + "execution.lock")
        if reason == "primary_cold":
            overflow.session.statuses.pop("https://compute.googleapis.com/compute/v1/" + overflow.instance)
        if reason == "unconfigured":
            monkeypatch.delenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE")
        if reason == "same_host":
            monkeypatch.setenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE", overflow.instance)
        if reason == "foreign_host":
            monkeypatch.setenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE", overflow.instance.replace("pilot-synthetic", "other") + "-secondary")
        if reason == "denied":
            assert overflow.request("/internal/bot/status", waiting, status="failed", sequence=1, detail="denied").status_code == 200
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    assert all(call[1] != overflow.secondary_url + "/start" for call in overflow.calls if call[0] == "post")


def test_overlapping_room_expires_with_a_warning_when_overflow_is_disabled(overflow, monkeypatch, caplog):
    monkeypatch.delenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE")
    overflow.track_primary()
    waiting, _ = overflow.queue_second()
    key = "executions/" + waiting["execution_id"]

    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    record, generation = overflow.store.load(key)
    assert record["status"] == "requesting_entry"
    record["entry_deadline"] = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    overflow.store.cas(key, record, generation)

    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    failed, _ = overflow.store.load(key)
    assert failed["failure_code"] == runtime.CLOUD_QUEUE_EXPIRED
    assert not [call for call in overflow.calls if call[0] == "post"]
    assert (f"execution={waiting['execution_id']} entry_deadline={record['entry_deadline']} "
            "overflow_configured=False") in caplog.text
    assert waiting["meeting_url"] not in caplog.text
    assert waiting["callback_token"] not in caplog.text


def test_overflow_does_not_wake_after_busy_recording_finishes(overflow):
    overflow.track_primary()
    overflow.queue_second()
    assert overflow.request("/internal/bot/status", overflow.primary, status="failed",
                            sequence=2, detail="execution_stopped").status_code == 200
    assert overflow.store.load(runtime.GCE_ACTIVE_KEY)[0] == {}
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    assert not [call for call in overflow.calls if call[0] == "post"]


def test_queue_reconciliation_warning_excludes_error_details(team, monkeypatch, caplog):
    from google.oauth2 import id_token
    from requests import HTTPError

    account = "scheduler@example.iam.gserviceaccount.com"
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", account)
    monkeypatch.setattr(id_token, "verify_oauth2_token",
                        lambda *args, **kwargs: {"email": account, "email_verified": True})
    monkeypatch.setattr(runtime, "reconcile_processing", lambda *args: (0, 0))
    team.store.prefix = ""
    team.store.bucket = SimpleNamespace(list_blobs=lambda **kwargs: [])

    def deny_queue_listing(_store):
        raise HTTPError("private diagnostic detail", response=SimpleNamespace(status_code=403))

    monkeypatch.setattr(runtime, "reconcile_gce_team_queue", deny_queue_listing)
    response = create_app(store=team.store).test_client().post(
        "/internal/calendar/sync", json={}, headers={"Authorization": "Bearer internal"})
    assert response.status_code == 200
    assert "HTTPError, HTTP 403" in caplog.text
    assert "private diagnostic detail" not in caplog.text


def test_auth_handoff_keeps_one_execution_and_wakes_standby_even_if_start_was_lost(overflow, capsys):
    p = overflow.primary
    overflow.session.start_code = 503
    for _ in range(2):
        assert overflow.request("/internal/bot/auth-handoff", p).status_code == 202
    logs = capsys.readouterr().out
    assert logs.count("google_auth_sign_in_required") == 1
    assert p["callback_token"] not in logs and p["meeting_url"] not in logs
    assert len([c for c in overflow.calls if c[0] == "post"]) == 1
    overflow.session.start_code = 200
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    assert [c[1] for c in overflow.calls if c[0] == "post"] == [overflow.secondary_url + "/start"] * 2
    assert len([c for c in overflow.calls if c[0] == "private-queue"]) == 1
    assert overflow.request("/internal/bot/authorize-entry", p).status_code == 204
    overflow.claimed.add(p["output_prefix"] + "execution.lock")
    runtime.reconcile_gce_team_queue(runtime._RequestReadCache(overflow.store))
    assert len([c for c in overflow.calls if c[0] == "post"]) == 2
    assert overflow.request("/internal/bot/status", p, status="joined", sequence=1).json["status"] == "joined"


@pytest.mark.parametrize("reason", ["token", "revoked", "expired", "claimed", "entry", "denied", "no_standby"])
def test_auth_handoff_only_before_entry_on_an_approved_live_unclaimed_marker(overflow, monkeypatch, reason):
    p = dict(overflow.primary)
    key = "executions/" + p["execution_id"]
    if reason == "token":
        p["callback_token"] = "wrong"
    if reason == "revoked":
        state, gen = overflow.store.load(overflow.key)
        state["config"]["enabled"] = False
        overflow.store.cas(overflow.key, state, gen)
    if reason == "expired":
        record, gen = overflow.store.load(key)
        record["entry_deadline"] = (datetime.now(UTC) - timedelta(minutes=1)).isoformat()
        overflow.store.cas(key, record, gen)
    if reason == "claimed":
        overflow.claimed.add(p["output_prefix"] + "execution.lock")
    if reason in {"entry", "denied"}:
        status = "failed" if reason == "denied" else "requesting_entry"
        assert overflow.request("/internal/bot/status", p, status=status, sequence=1, detail="denied").status_code == 200
    if reason == "no_standby":
        monkeypatch.delenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE")
    assert overflow.request("/internal/bot/auth-handoff", p).status_code in {403, 409}
    assert not overflow.store.load(key)[0].get("auth_handoff")
    assert not [c for c in overflow.calls if c[0] == "post"]


def test_video_is_limited_to_granted_selection_and_checked_again_at_admission(team, monkeypatch):
    config = team.store.load(team.key)[0]["config"]
    grant = runtime.video_approval_key(team.owner, config)
    assert not runtime.video_approved(team.owner, config, team.event)
    monkeypatch.setenv("MEET_VIDEO_SCOPES", grant)
    assert runtime.video_approved(team.owner, config, team.event)
    for changed in ({"enabled": False}, {"consent_mode": "ask"}, {"scope_revision": "new"},
                    {"calendar_ids": ["primary", "other"]}):
        assert not runtime.video_approved(team.owner, {**config, **changed}, team.event)
    for changed in ({"calendar_id": "browser"}, {"calendar_id": "not-selected"},
                    {"join_url": "https://teams.microsoft.com/meet/12345"}):
        assert not runtime.video_approved(team.owner, config, {**team.event, **changed})
    assert not runtime.video_approved("other@example.com", config, team.event)
    team.dispatch(team.owner, team.event)
    payload = team.calls[0][2]
    assert payload["capture_video"] is True and payload["consent"]["video"] is True
    execution = payload["execution_id"]
    record = team.store.load("executions/" + execution)[0]
    assert record["capture_video"] is True and runtime.current_gce_entry_target(runtime._RequestReadCache(team.store), record, execution)
    monkeypatch.delenv("MEET_VIDEO_SCOPES")
    assert runtime.current_gce_entry_target(runtime._RequestReadCache(team.store), record, execution) is None


def test_shared_meet_matches_approved_organizer_only_for_same_occurrence(team, monkeypatch):
    config = team.store.load(team.key)[0]["config"]
    monkeypatch.setenv("MEET_VIDEO_SCOPES", runtime.video_approval_key(team.owner, config))
    guest = "other@example.com"
    assert runtime.capture_meet_video(runtime._RequestReadCache(team.store), guest, config, team.event)
    for changed in ({"participant_roster": [guest]}, {"ical_uid": "different"}, {"organizer_email": guest},
                    {"start": "2030-01-01T00:00:00Z"}, {"join_url": "https://meet.google.com/bbb-cccc-ddd"}):
        assert not runtime.capture_meet_video(runtime._RequestReadCache(team.store), guest, config, {**team.event, **changed})

    for status in ("joined", "recording", "cancelled"):
        state, generation = team.store.load(team.key)
        state["events"][team.event["id"]]["status"] = status
        team.store.cas(team.key, state, generation)
        assert runtime.capture_meet_video(runtime._RequestReadCache(team.store), guest, config, team.event) is (status != "cancelled")


def test_team_video_default_uses_current_calendar_approval_and_rechecks_at_admission(team, monkeypatch):
    monkeypatch.delenv("MEET_VIDEO_SCOPES", raising=False)
    monkeypatch.setenv("MEET_TEAM_VIDEO_DEFAULT", "1")
    config = team.store.load(team.key)[0]["config"]
    assert runtime.video_approved(team.owner, config, team.event)
    for changed in ({"enabled": False}, {"consent_mode": "ask"}, {"scope_revision": "changed"},
                    {"calendar_ids": ["other"]}):
        assert not runtime.capture_meet_video(team.store, team.owner, {**config, **changed}, team.event)
    for changed in ({"video_disabled": True}, {"calendar_id": "browser"}, {"response": "declined"},
                    {"manual_desktop": True}, {"calendar_excluded": True}, {"status": "cancelled"},
                    {"join_url": "https://teams.microsoft.com/meet/12345"}):
        assert not runtime.capture_meet_video(team.store, team.owner, config, {**team.event, **changed})
    assert not runtime.capture_meet_video(team.store, "guest@external.example", config, team.event)
    monkeypatch.setenv("REEL_ACCOUNT_ACCESS", "public")
    assert not runtime.capture_meet_video(team.store, team.owner, config, team.event)
    monkeypatch.delenv("REEL_ACCOUNT_ACCESS")
    team.dispatch(team.owner, team.event)
    payload = team.calls[0][2]
    assert payload["capture_video"] and payload["consent"]["video"]
    assert payload["display_name"] == "Notetaker AI - recording audio and video"
    execution = payload["execution_id"]
    record = team.store.load("executions/" + execution)[0]
    cache = runtime._RequestReadCache(team.store)
    assert runtime.current_gce_entry_target(cache, record, execution)
    state, generation = team.store.load(team.key)
    state["events"][team.event["id"]]["video_disabled"] = True
    team.store.cas(team.key, state, generation)
    assert runtime.current_gce_entry_target(cache, record, execution) is None


def test_team_video_default_respects_other_invitees_even_if_organizer_dispatches(team, monkeypatch):
    monkeypatch.setenv("MEET_TEAM_VIDEO_DEFAULT", "1")
    monkeypatch.delenv("MEET_VIDEO_SCOPES", raising=False)
    config = team.store.load(team.key)[0]["config"]
    guest = "other@example.com"
    event = {**team.event, "participant_roster": [team.owner, guest, "guest@external.example"]}
    key = team.save(guest, "other-uid", {**event, "participant_roster": [guest, team.owner]})
    cache = runtime._RequestReadCache(team.store)
    assert runtime.capture_meet_video(cache, team.owner, config, event)

    def choose(who, calendar_key, enabled):
        state, generation = team.store.load(calendar_key)
        runtime.save_video_preference(cache, who, state, generation, state["events"][event["id"]], enabled)

    choose(guest, key, False)
    assert not runtime.capture_meet_video(cache, team.owner, config, event)
    assert runtime.capture_meet_video(cache, team.owner, config, {**event, "start": "2035-01-01T12:00:00Z"})
    choose(team.owner, team.key, False)
    choose(guest, key, True)
    assert not runtime.capture_meet_video(cache, team.owner, config, event)
    choose(team.owner, team.key, True)
    assert runtime.capture_meet_video(cache, team.owner, config, event)


def test_peer_opt_out_rechecked_at_admission_and_busy_room_preserved_on_read_error(team, monkeypatch):
    monkeypatch.setenv("MEET_TEAM_VIDEO_DEFAULT", "1")
    team.dispatch(team.owner, team.event)
    execution = team.calls[0][2]["execution_id"]
    record = team.store.load("executions/" + execution)[0]
    cache = runtime._RequestReadCache(team.store)
    assert runtime.current_gce_entry_target(cache, record, execution)
    key = runtime.video_preference_key(team.event)
    team.store.cas(key, {"audio_only": [runtime.digest("other@example.com")]}, 0)
    assert runtime.current_gce_entry_target(cache, record, execution) is None
    original = cache.load_fresh

    def interrupted(name, **kwargs):
        if name == key:
            raise TimeoutError()
        return original(name, **kwargs)

    monkeypatch.setattr(cache, "load_fresh", interrupted)
    assert runtime.current_gce_entry_target(cache, record, execution) is None
    assert runtime.current_gce_entry_target(cache, record, execution, active=True)


def test_stale_video_enable_cannot_remove_a_newer_audio_only_choice(team, monkeypatch):
    key = runtime.video_preference_key(team.event)
    state, generation = team.store.load(team.key)
    event = state["events"][team.event["id"]]
    original = team.store.cas

    def concurrent_choice(name, value, gen, **kwargs):
        result = original(name, value, gen, **kwargs)
        if name == team.key:
            original(key, {"audio_only": [runtime.digest(team.owner)]}, 0)
        return result

    monkeypatch.setattr(team.store, "cas", concurrent_choice)
    with pytest.raises(RuntimeError, match="generation precondition"):
        runtime.save_video_preference(team.store, team.owner, state, generation, event, True)
    assert team.store.load(key)[0]["audio_only"] == [runtime.digest(team.owner)]
