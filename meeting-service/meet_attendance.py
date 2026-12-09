"""Resolve recording recipients from Google Workspace Meet audit events."""

import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from calendar_meetings import canonical_join_url


class AttendanceUnavailable(Exception):
    """Retry or show that the provider could not verify the occurrence."""


def _instant(value):
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            pass
    if not isinstance(value, datetime) or value.utcoffset() is None:
        raise AttendanceUnavailable("Conference time unavailable")
    return value


def _pages(get_json, url, field, params):
    tokens = set()
    for _ in range(100):
        page = get_json(url, params)
        if not isinstance(page, dict) or not isinstance(page.get(field, []), list):
            raise AttendanceUnavailable("Invalid attendance response")
        yield from page.get(field, [])
        token = page.get("nextPageToken")
        if not token:
            return
        if not isinstance(token, str) or token in tokens:
            break
        tokens.add(token)
        params = dict(params, pageToken=token)
    raise AttendanceUnavailable("Incomplete attendance response")


def isolated_calendar_series(calendar, calendar_id, event):
    """Allow a series-level audit id only for one isolated Calendar instance."""
    series = event.get("recurringEventId")
    if not series or not calendar_id:
        return None
    start = _instant(event["start"]["dateTime"]) - timedelta(days=1)
    end = _instant(event["end"]["dateTime"]) + timedelta(days=1)
    page = calendar.events().instances(
        calendarId=calendar_id, eventId=series, timeMin=start.isoformat(), timeMax=end.isoformat(),
        showDeleted=False, maxResults=2, fields="nextPageToken,items(id,status)",
    ).execute()
    items = page.get("items", [])
    if (not page.get("nextPageToken") and len(items) == 1
            and items[0].get("id") == event.get("id") and items[0].get("status") != "cancelled"):
        return series
    return None


def verified_audit_emails(get_json, *, event, unresolved=None, conference_ids=None):
    """Match call-ended endpoints to the exact Calendar occurrence before sharing."""
    safe = canonical_join_url(event.get("join_url"))
    url = urlsplit(safe[0]) if safe else None
    if not url or url.hostname != "meet.google.com" or not re.fullmatch(r"/[a-z]{3}-[a-z]{4}-[a-z]{3}/?", url.path):
        raise AttendanceUnavailable("Unsupported meeting provider or room")

    code = url.path.strip("/").replace("-", "").upper()
    organizer = str(event.get("organizer_email") or "").lower()
    event_id = event.get("provider_event_id")
    if not organizer or not isinstance(event_id, str) or not event_id:
        raise AttendanceUnavailable("Calendar identity unavailable")
    start, end = _instant(event["start"]), _instant(event["end"])
    if not start < end:
        raise AttendanceUnavailable("Invalid calendar occurrence")
    audit_ids = {event_id}
    if event.get("verified_series_id"):
        audit_ids.add(event["verified_series_id"])
    params = {"eventName": "call_ended", "filters": f"meeting_code=={code}",
              "startTime": (start - timedelta(days=1)).astimezone(timezone.utc).isoformat(),
              "endTime": min(end + timedelta(days=1), datetime.now(timezone.utc)).isoformat(),
              "fields": "nextPageToken,items(id(time),events(name,parameters(name,value,intValue)))",
              "maxResults": 1000}
    endpoint = "https://admin.googleapis.com/admin/reports/v1/activity/users/all/applications/meet"
    conferences, recipients, missing = set(), {}, {}
    for activity in _pages(get_json, endpoint, "items", params):
        left = _instant(activity.get("id", {}).get("time"))
        for row in activity.get("events", []):
            if row.get("name") != "call_ended":
                continue
            fields = {p["name"]: p.get("value", p.get("intValue")) for p in row.get("parameters", [])}
            if (str(fields.get("meeting_code")).replace("-", "").upper() != code
                    or str(fields.get("organizer_email")).lower() != organizer
                    or fields.get("calendar_event_id") not in audit_ids):
                continue
            try:
                duration = int(fields["duration_seconds"])
            except (TypeError, KeyError, ValueError):
                raise AttendanceUnavailable("Missing participant session duration") from None
            if duration < 0 or duration > 86400:
                raise AttendanceUnavailable("Invalid participant session duration")
            conference = fields.get("conference_id")
            if not isinstance(conference, str) or not conference:
                raise AttendanceUnavailable("Missing conference identity")
            if left >= start and left - timedelta(seconds=duration) < end:
                conferences.add(conference)
            email = str(fields.get("identifier") or "").strip().lower()
            if (str(fields.get("identifier_type")).lower() == "email_address"
                    and re.fullmatch(r"[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z0-9-]+", email)):
                if not email.endswith("@resource.calendar.google.com"):
                    recipients.setdefault(conference, set()).add(email)
            else:
                missing.setdefault(conference, set()).add(fields.get("endpoint_id") or str(left))
    if len(conferences) != 1:
        raise AttendanceUnavailable("No unique conference attendance report yet")
    conference = conferences.pop()
    if conference_ids is not None:
        conference_ids.append(conference)
    if unresolved is not None:
        unresolved.extend(["unidentified_participant"] * len(missing.get(conference, ())))
    return sorted(recipients.get(conference, ()))
