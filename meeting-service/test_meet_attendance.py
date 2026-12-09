import pytest

from meet_attendance import AttendanceUnavailable, isolated_calendar_series, verified_audit_emails


EVENT = {"join_url": "https://meet.google.com/aaa-bbbb-ccc", "provider_event_id": "series_20260401T100000Z",
         "organizer_email": "host@example.org", "start": "2026-04-01T10:00:00Z", "end": "2026-04-01T11:00:00Z",
         "verified_series_id": "series", "participant_roster": ["absent@example.org"]}


def row(email="walkin@example.org", time="2026-04-01T10:50:00Z", **overrides):
    fields = dict(meeting_code="AAABBBBCCC", organizer_email=EVENT["organizer_email"], calendar_event_id="series",
                  duration_seconds="1500", conference_id="single", identifier_type="email_address", identifier=email)
    fields.update(overrides)
    return {"id": {"time": time}, "events": [{"name": "call_ended", "parameters": [
        {"name": k, "intValue" if k == "duration_seconds" else "value": v} for k, v in fields.items()]}]}


def lookup(pages, missing=None, event=EVENT):
    def get(url, params):
        assert url.startswith("https://admin.googleapis.com/")
        assert params["filters"] == "meeting_code==AAABBBBCCC"
        return pages[params.get("pageToken")]
    return verified_audit_emails(get, event=event, unresolved=missing)


def test_verifies_actual_attendees_including_guests_and_excludes_invite_only():
    missing = []
    result = lookup({None: {"items": [row(), row(email="room@resource.calendar.google.com"),
                                      row(email="phone", identifier_type="phone_number")], "nextPageToken": "more"},
                     "more": {"items": [row(), row(email="other@example.org", calendar_event_id="different"),
                                        row(email="wrong@example.org", organizer_email="wrong@example.org"),
                                        row(email="previous@example.org", conference_id="previous", time="2026-03-25T10:50:00Z"),
                                        row(email="latejoin@example.org", time="2026-04-01T12:50:00Z")]}}, missing)
    assert result == ["latejoin@example.org", "walkin@example.org"]
    assert missing == ["unidentified_participant"]


@pytest.mark.parametrize("pages", [
    {None: {"items": []}},
    {None: {"items": [row(), row(conference_id="second")]}},
    {None: {"items": [row(conference_id="")]}},
    {None: {"items": [row(duration_seconds="invalid")]}},
    {None: {"items": [], "nextPageToken": "loop"}, "loop": {"nextPageToken": "loop"}},
])
def test_does_not_deliver_for_missing_ambiguous_or_incomplete_roster(pages):
    with pytest.raises(AttendanceUnavailable):
        lookup(pages)

def test_bare_series_cannot_authorize_adjacent_recurring_meetings():
    from unittest.mock import Mock
    service = Mock()
    instance = {"id": EVENT["provider_event_id"], "recurringEventId": "series",
                "start": {"dateTime": EVENT["start"]}, "end": {"dateTime": EVENT["end"]}}
    page = service.events.return_value.instances.return_value.execute
    page.return_value = {"items": [{"id": instance["id"]}, {"id": "adjacent"}]}
    assert isolated_calendar_series(service, "primary", instance) is None
    event = {**EVENT, "verified_series_id": None}
    with pytest.raises(AttendanceUnavailable):
        lookup({None: {"items": [row()]}}, event=event)
    assert lookup({None: {"items": [row(calendar_event_id=instance["id"])]}}, event=event)
    page.return_value = {"items": [{"id": instance["id"]}]}
    assert isolated_calendar_series(service, "primary", instance) == "series"
