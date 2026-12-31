import json
import sys
import types

import pytest

import calendar_runtime
from calendar_meetings import CalendarMeetingError, CalendarMeetings, org_placeholder_uid, same_account


class Blob:
    def __init__(self, name):
        self.name = name


class Bucket:
    def __init__(self, store):
        self.store = store

    def list_blobs(self, prefix, **_):  # noqa: D401
        return [Blob(f"p/{k}.json") for k in sorted(self.store.data) if f"p/{k}".startswith(prefix)]


class Store:
    prefix = "p"

    def __init__(self):
        self.data, self.gen = {}, {}
        self.bucket = Bucket(self)

    def load(self, key, **_):
        return (json.loads(json.dumps(self.data[key])), self.gen[key]) if key in self.data else (None, 0)

    def cas(self, key, state, generation, **_):
        if self.gen.get(key, 0) != generation:
            raise RuntimeError("conflict")
        self.data[key] = json.loads(json.dumps(state))
        self.gen[key] = generation + 1
        return self.gen[key]


class Factory:
    def __init__(self, reachable=(), directory=()):
        self.ok, self.directory = set(reachable), set(directory)

    def reachable(self, email):
        return email in self.ok

    def directory_emails(self, domain, admin):
        return self.directory


@pytest.fixture
def org(monkeypatch):
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "northwind.example")
    monkeypatch.setenv("MEETING_ORG_AUTO_ENROLL", "northwind.example")
    monkeypatch.delenv("REEL_PUBLIC_ACCOUNTS", raising=False)
    monkeypatch.delenv("MEETING_SLACK_ROSTER_FALLBACK", raising=False)


def workspace_reader(monkeypatch, lookup):
    app = types.ModuleType("canonical_delivery.app")
    app.configured_slack_recaps = lambda: types.SimpleNamespace(workspace_name=lookup)
    monkeypatch.setitem(sys.modules, "canonical_delivery.app", app)


def key(email):
    return "calendar/" + calendar_runtime.digest(email)


def test_everyone_in_the_company_is_enrolled_once_and_opt_outs_are_kept(org, monkeypatch):
    store = Store()
    monkeypatch.setenv("MEETING_DIRECTORY_ADMIN", "jordan@northwind.example")
    store.data[key("jordan@northwind.example")] = {"config": {"enabled": True, "calendar_ids": ["x"], "owner_uid": "u1", "consent_mode": "approved"},
        "events": {"e": {"attendees": ["avery@northwind.example", "client@example.com"]}}}
    store.data[key("bo@northwind.example")] = {"config": {"enabled": False, "calendar_ids": ["bo@northwind.example"], "owner_uid": "u2"}, "events": {}}
    store.data[key("harper@northwind.example")] = {"identity": {"owner_email": "harper@northwind.example", "owner_uid": "real-k"}, "config": None, "events": {}}
    for k in list(store.data):
        store.gen[k] = 1
    factory = Factory(reachable={"avery@northwind.example", "bo@northwind.example", "harper@northwind.example", "new@northwind.example"},
                      directory={"new@northwind.example", "gone@northwind.example", "harper@northwind.example"})
    enrolled = calendar_runtime.enroll_organization(store, factory)
    assert enrolled == ["avery@northwind.example", "harper@northwind.example", "new@northwind.example"]
    avery = store.data[key("avery@northwind.example")]["config"]
    assert avery["enabled"] and avery["consent_mode"] == "ask" and avery["calendar_ids"] == ["primary"]
    assert avery["owner_uid"] == org_placeholder_uid("avery@northwind.example")
    assert store.data[key("harper@northwind.example")]["config"]["owner_uid"] == "real-k"
    assert store.data[key("jordan@northwind.example")]["config"]["consent_mode"] == "approved"
    assert store.data[key("bo@northwind.example")]["config"]["enabled"] is False  # switched off stays off
    assert key("client@example.com") not in store.data and key("gone@northwind.example") not in store.data
    # Runs at most hourly.
    assert calendar_runtime.enroll_organization(store, factory) == []


def test_enrolment_is_off_unless_configured(monkeypatch):
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "northwind.example")
    monkeypatch.delenv("MEETING_ORG_AUTO_ENROLL", raising=False)
    assert calendar_runtime.enroll_organization(Store(), Factory(reachable={"a@northwind.example"})) == []


@pytest.mark.parametrize("grant", ["readonly", "existing"])
def test_directory_names_batch_requests_only_missing_internal_invitees(org, monkeypatch, grant):
    monkeypatch.setenv("MEETING_DIRECTORY_EXISTING_USER_GRANT", "1" if grant == "existing" else "0")
    from googleapiclient import discovery

    monkeypatch.setenv("MEETING_DIRECTORY_ADMIN", "admin@northwind.example")
    monkeypatch.setenv("REEL_ACCOUNT_ACCESS", "organization")
    owner = "owner@northwind.example"
    a, b, c, d, e = [f"{letter}@northwind.example" for letter in "abcde"]
    roster = [owner, a, b, c, d, e, "guest@example.com"]
    record = {"provider": "meet", "owner_email": owner, "attendees": roster + ["unlisted@northwind.example"]}
    event = {"calendar_id": "primary", "provider_event_id": "event", "participant_roster": roster}
    names = {owner.upper(): "Calendar Owner"}
    calls = []

    class Credentials:
        def with_subject(self, subject):
            assert subject == "admin@northwind.example"
            return self

        def refresh(self, request):
            assert request.http.timeout == 6

    def credentials(scopes):
        expected = "admin.directory.user.readonly" if grant == "readonly" else "admin.directory.user"
        assert scopes == ["https://www.googleapis.com/auth/" + expected]
        return Credentials()

    class Directory:
        def new_batch_http_request(self, callback):
            self.callback = callback
            return self

        def users(self):
            return self

        def get(self, *, userKey, fields):
            assert fields == "primaryEmail,aliases,nonEditableAliases,name(displayName,fullName),suspended,archived"
            return userKey

        def add(self, request, *, request_id):
            assert request == request_id
            calls.append(request_id)

        def execute(self):
            self.callback(a, {"primaryEmail": "alias-owner@northwind.example", "aliases": [a],
                              "name": {"displayName": "Avery Stone", "fullName": "Legal Name"}}, None)
            self.callback(b, {"primaryEmail": b, "name": {"fullName": "Bo Novak"}}, None)
            self.callback(c, {"primaryEmail": c, "name": {}}, None)
            self.callback(d, {"primaryEmail": "unrelated@northwind.example", "name": {"fullName": "Wrong Person"}}, None)
            self.callback(e, {"primaryEmail": e, "suspended": True, "name": {"fullName": "Former User"}}, None)

    monkeypatch.setattr(calendar_runtime.GoogleCalendarFactory, "_credentials", staticmethod(credentials))
    monkeypatch.setattr(discovery, "build", lambda *args, **kwargs: Directory())
    assert calendar_runtime.directory_attendee_names(record, event, names) == {a: "Avery Stone", b: "Bo Novak"}
    assert calls == [a, b, c, d, e]
    assert names == {owner.upper(): "Calendar Owner"}
    slack_calls = []
    monkeypatch.setenv("MEETING_SLACK_ROSTER_FALLBACK", "true")
    workspace_reader(monkeypatch, lambda email: slack_calls.append(email) or "Casey Lee")
    assert calendar_runtime.directory_attendee_names(record, event, names) == {
        a: "Avery Stone", b: "Bo Novak", c: "Casey Lee"}
    assert slack_calls == [c]


def test_directory_names_are_optional_without_config_or_on_provider_failure(org, monkeypatch):
    owner = "owner@northwind.example"
    record = {"provider": "meet", "owner_email": owner, "attendees": [owner]}
    event = {"calendar_id": "primary", "provider_event_id": "event", "attendees": [owner]}
    monkeypatch.delenv("MEETING_DIRECTORY_ADMIN", raising=False)
    assert calendar_runtime.directory_attendee_names(record, event, None) is None
    monkeypatch.setenv("MEETING_DIRECTORY_ADMIN", "admin@northwind.example")

    def unavailable(_):
        raise TimeoutError()

    monkeypatch.setattr(calendar_runtime.GoogleCalendarFactory, "_credentials", staticmethod(unavailable))
    assert calendar_runtime.directory_attendee_names(record, event, None) == {}
    assert calendar_runtime.directory_attendee_names(record, event, {owner: "Calendar Name"}) is None
    assert calendar_runtime.directory_attendee_names(record, {**event, "calendar_id": "browser"}, None) is None
    assert calendar_runtime.directory_attendee_names(record, {**event, "attendees": []}, None) is None
    monkeypatch.setenv("REEL_ACCOUNT_ACCESS", "public")
    assert calendar_runtime.directory_attendee_names(record, event, None) is None


def test_workspace_names_read_only_for_missing_internal_invitees(org, monkeypatch):
    owner = "owner@northwind.example"
    a, b, c, d, e = [f"{letter}@northwind.example" for letter in "abcde"]
    roster = [owner, a, b, c, d, e, "outside@example.com"]
    record = {"provider": "meet", "owner_email": owner, "attendees": roster + ["extra@northwind.example"]}
    event = {"calendar_id": "primary", "provider_event_id": "event", "participant_roster": roster}
    known = {owner: "Owner Name"}
    monkeypatch.setenv("MEETING_DIRECTORY_ADMIN", owner)
    monkeypatch.setattr(calendar_runtime.GoogleCalendarFactory, "_credentials",
                        staticmethod(lambda _: (_ for _ in ()).throw(TimeoutError())))
    calls = []
    profiles = {a: "Avery Stone", b: "Bo", c: "Casey Lee", d: "casey lee", e: "Owner Name"}
    def lookup(email):
        calls.append(email)
        return profiles[email]

    workspace_reader(monkeypatch, lookup)
    assert calendar_runtime.directory_attendee_names(record, event, known) == {}
    assert calls == []
    monkeypatch.setenv("MEETING_SLACK_ROSTER_FALLBACK", "true")
    assert calendar_runtime.directory_attendee_names(record, event, known) == {a: "Avery Stone"}
    assert calls == [a, b, c, d, e]
    assert known == {owner: "Owner Name"}
    assert calendar_runtime.directory_attendee_names(record, {**event, "calendar_id": "browser"}, known) is None
    monkeypatch.setenv("REEL_ACCOUNT_ACCESS", "public")
    assert calendar_runtime.directory_attendee_names(record, event, known) is None
    assert calls == [a, b, c, d, e]


@pytest.mark.parametrize("reason", ["limit", "budget", "failure"])
def test_workspace_names_stop_on_failure_or_budget(org, monkeypatch, reason, caplog):
    owner = "owner@northwind.example"
    roster = [f"user{i}@northwind.example" for i in range(26 if reason == "limit" else 3)]
    record = {"provider": "meet", "owner_email": owner, "attendees": roster}
    event = {"calendar_id": "primary", "provider_event_id": "event", "attendees": roster}
    monkeypatch.setenv("MEETING_DIRECTORY_ADMIN", owner)
    monkeypatch.setenv("MEETING_SLACK_ROSTER_FALLBACK", "true")
    monkeypatch.setattr(calendar_runtime.GoogleCalendarFactory, "_credentials",
                        staticmethod(lambda _: (_ for _ in ()).throw(TimeoutError())))
    calls = []
    def lookup(email):
        calls.append(email)
        if reason == "failure":
            raise RuntimeError("private details " + email)
        return "Example User"
    workspace_reader(monkeypatch, lookup)
    if reason == "budget":
        monkeypatch.setattr(calendar_runtime, "time", types.SimpleNamespace(monotonic=lambda: 20 * len(calls)))
    assert calendar_runtime.directory_attendee_names(record, event, None) == {}
    assert calls == ([] if reason == "limit" else [roster[0]])
    assert "private details" not in caplog.text and roster[0] not in caplog.text


def test_only_the_verified_company_address_can_use_an_enrolled_id(org):
    uid = org_placeholder_uid("avery@northwind.example")
    assert same_account(uid, {"sub": "firebase-avery", "email": "avery@northwind.example", "email_verified": True})
    assert not same_account(uid, {"sub": "firebase-bo", "email": "bo@northwind.example", "email_verified": True})
    assert not same_account(uid, {"sub": "x", "email": "avery@northwind.example", "email_verified": False})
    assert not same_account("real-uid", {"sub": "other", "email": "avery@northwind.example", "email_verified": True})
    CalendarMeetings._verify_binding({"identity": {"owner_uid": uid}},
                                     {"sub": "firebase-avery", "email": "avery@northwind.example", "email_verified": True})
    with pytest.raises(CalendarMeetingError):
        CalendarMeetings._verify_binding({"identity": {"owner_uid": uid}},
                                         {"sub": "firebase-bo", "email": "bo@northwind.example", "email_verified": True})



def test_unreachable_addresses_wait_a_day_and_a_slow_pass_resumes(org):
    store = Store()
    store.data[key("jordan@northwind.example")] = {"config": {"enabled": True}, "events": {"e": {"attendees": ["team@northwind.example", "avery@northwind.example"]}}}
    store.gen[key("jordan@northwind.example")] = 1
    factory = Factory(reachable={"avery@northwind.example"})
    assert calendar_runtime.enroll_organization(store, factory, budget_seconds=0) == []  # out of time: nothing done
    assert calendar_runtime.enroll_organization(store, factory) == ["avery@northwind.example"]  # resumed next run
    assert "team@northwind.example" in store.data["org-enrollment/last"]["unreachable"]
