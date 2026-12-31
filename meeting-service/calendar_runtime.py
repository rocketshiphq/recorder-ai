"""Calendar tasks and one consent-authorized, private bot execution per occurrence."""
import re
import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import time
import uuid
from datetime import UTC, datetime, timedelta
from urllib.parse import urlsplit

from flask import jsonify, redirect, request
from google.api_core.exceptions import NotFound, PreconditionFailed, ServerError, TooManyRequests
from google.auth.exceptions import TransportError
from requests.exceptions import ConnectionError, Timeout

from calendar_meetings import (same_account, org_placeholder_uid, _kept_uid, DISPATCH_LEAD_SECONDS, ENTRY_LEAD_SECONDS, LOCAL_FIRST_GRACE_SECONDS, CalendarMeetingError, CalendarMeetings,
                               CalendarProviderError, CalendarSelectionChanged, DesktopEntryDenied, DesktopEntryInProgress, GoogleCalendarFactory,
                               canonical_join_url, cloud_capture_enabled, cloud_requires_calendar,
                               effective_cloud_providers, automatic_entry_allowed, cloud_entry_allowed)
from reel_organization import is_internal_email, meeting_domain_enabled, organization_domain, public_account_access, trusted_origins


PROCESSING_TERMINAL_STATES = {"delivered", "private_notes_ready", "no_speech", "transcript_too_long", "review_required",
                              "calendar_selection_required", "recovered", "audio_unavailable"}
DESKTOP_STOP_REASONS = {"user_stopped", "source_lost", "call_ended", "scheduled_end", "permission_revoked", "capture_failed", "unknown"}
CLOUD_STOP_REASONS = {"meeting_ended", "duration_limit", "room_empty", "meeting_silent"}
RECOVERY_ASSETS = {"system-audio.wav", "recording.mp4"}
DESKTOP_RESERVATION_SECONDS = 180
DESKTOP_READY_SECONDS = 60
CLOUD_QUEUE_EXPIRED = "meet_worker_queue_expired"
CLOUD_QUEUE_EXPIRED_DETAIL = "Notetaker could not start before the Google Meet entry window closed."
CLOUD_QUEUE_PENDING_DETAIL = "Waiting for the Google Meet worker to become available."
GCE_OVERFLOW_GRACE = timedelta(seconds=60)
GCE_QUEUE_WAIT_WARNING = timedelta(minutes=3)
GCE_ACTIVE_KEY = "gce-team-queue/active"
GCE_INSTANCE_PATH = r"projects/[a-z][a-z0-9-]+/zones/[a-z0-9-]+/instances/[a-z][a-z0-9-]+"
PROVIDER_ACTION_CODES = {"provider_sign_in_required", "provider_verification_required",
                         "provider_automation_blocked", "provider_notes_consent_required"}
CLOUD_FAILURE_CODES = {
    "startup": {"entry_authorization_failed", "guest_join_failed", "guest_join_timeout", "join_page_unavailable", "join_not_available",
                "media_start_failed", "media_start_timeout", "display_unavailable", "browser_launch_failed",
                "browser_launch_timeout", "context_create_failed", "context_create_timeout",
                "driver_start_failed", "driver_start_timeout", "capture_deadline_expired", CLOUD_QUEUE_EXPIRED},
    "lobby_timeout": {"admission_timeout", "admission_unconfirmed"},
    "lobby_denied": {"denied"},
    "auth": {"google_auth_profile_invalid", "google_auth_profile_unavailable", "google_auth_account_mismatch",
             "google_auth_failed", "google_auth_timeout", "human_action_required",
             "google_auth_sign_in_required", "google_auth_unexpected_page",
             "google_auth_navigation_unavailable", "google_auth_indicator_unavailable", *PROVIDER_ACTION_CODES},
    "capture_interrupted": {"media_stalled", "meeting_access_lost", "meeting_connection_lost", "recorder_exited",
                            "recorder_start_failed", "recording_start_failed", "recording_start_timeout",
                            "recording_monitor_failed", "recording_monitor_timeout", "execution_stopped"},
}

# A recorder crash or local sign-in failure is distinct from the host refusing
# entry, a consent gate or revoked access. Never infer eligibility from a broad
# failure category alone. The continuation route also requires fresh consent.
INTERRUPTED_CAPTURE = CLOUD_FAILURE_CODES["capture_interrupted"] - {"meeting_access_lost", "execution_stopped"}
LOCAL_BACKUP_CODES = (
    (CLOUD_FAILURE_CODES["startup"] - {"entry_authorization_failed", "capture_deadline_expired"})
    | {code for code in CLOUD_FAILURE_CODES["auth"] if code.startswith("google_auth_")}
    | INTERRUPTED_CAPTURE
)
HEARTBEAT_GRACE_SECONDS = 90


def permits_local_fallback(record):
    category = record.get("failure_category")
    return record.get("status") == "failed" and (
        category in {"lobby_denied", "lobby_timeout"} or (
            category in {"auth", "startup", "capture_interrupted"} and record.get("local_fallback_allowed") is True))


def capture_health(item, record, now):
    if not record or record.get("status") != "recording":
        return
    if record.get("audio_warning") == "prolonged_silence":
        item["audio_warning"] = "prolonged_silence"
    seen = record.get("heartbeat_at")
    if type(seen) in (float, int) and now.timestamp() - seen >= HEARTBEAT_GRACE_SECONDS:
        item["capture_stale"] = True

# How long a cloud recording may follow a meeting past its scheduled end.
OVERRUN_ALLOWANCE = timedelta(hours=2)


NOTES_LOCATION = "the meeting library"


def notes_location():
    """Where people find meeting notes, as named in invitation status messages."""
    return os.getenv("REEL_NOTES_LOCATION_NAME", "").strip() or NOTES_LOCATION


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def cloud_error_status(error):
    response = getattr(error, "response", None)
    code = getattr(response, "status_code", None) or getattr(error, "code", None)
    return type(error).__name__, code if isinstance(code, int) else "unavailable"


def advance_calendar_cursor(store, key, generation, after):
    checkpoint = {"after": after, "write_id": uuid.uuid4().hex}
    # Keep the same generation and write ID across retries. A timed-out
    # upload may have committed, or another sweep may have advanced first.
    for attempt in range(3):
        try:
            return store.cas(key, checkpoint, generation, timeout=2)
        except PreconditionFailed:
            if not attempt:
                raise
            current, current_generation = store.load_fresh(key, timeout=2)
            if current == checkpoint:
                return current_generation
            raise
        except TooManyRequests:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)
        except (ServerError, ConnectionError, Timeout, TransportError):
            if attempt:
                raise
            time.sleep(1)


def organization_desktop(email):
    return (not public_account_access() and meeting_domain_enabled() and is_internal_email(email)
            and os.getenv("MEETING_CAPTURE_PROVIDER") == "desktop")


def desktop_claims_enabled(email):
    return (organization_desktop(email) and os.getenv("REEL_DESKTOP_CLAIMS") == "1"
            and not os.getenv("MEETING_CLOUD_PROVIDERS", "").strip())


def delivery_note_id(event, record):
    """Match canonical_delivery.app.deliver using the original series occurrence."""
    if event.get("ical_uid") and event.get("desktop_occurrence_start"):
        original = datetime.fromisoformat(event["desktop_occurrence_start"]).astimezone(UTC)
        identity = ["calendar", event["ical_uid"], original.isoformat().replace("+00:00", "Z")]
    elif event.get("calendar_id") == "browser" and record.get("owner_email") and record.get("meeting_id"):
        identity = ["manual", record["owner_email"], record["meeting_id"]]
    else:
        return None
    return "reel_" + digest(json.dumps(identity, separators=(",", ":"), ensure_ascii=False))


def shared_cloud_capture_key(event):
    if not all(event.get(key) for key in ("ical_uid", "organizer_email", "participant_roster", "join_url")):
        return ""
    url = urlsplit(event["join_url"])
    occurrence = datetime.fromisoformat(event["start"].replace("Z", "+00:00")).astimezone(UTC).isoformat()
    return "sharedcapture/" + digest(json.dumps([event["ical_uid"], event["organizer_email"],
        url.hostname, url.path.rstrip("/"), occurrence, event["participant_roster"]], separators=(",", ":")))


def owner_occurrence(owner, event):
    url = urlsplit(event["join_url"])
    start = datetime.fromisoformat(event["start"].replace("Z", "+00:00")).astimezone(UTC).isoformat()
    return digest(json.dumps([owner, url.hostname, url.path.rstrip("/"), start]))


def desktop_entry_key(owner, event):
    shared = None if public_account_access() else shared_cloud_capture_key(event)
    return shared or "desktopentry/" + owner_occurrence(owner, event)


def gce_pilot_target(owner, provider, event_id):
    owners = os.getenv("BOT_GCE_PILOT_OWNER_EMAILS", "").lower().split(",")
    if provider != "meet" or owner not in {email.strip() for email in owners if email.strip()}:
        return None
    allowed_events = {item.strip() for item in os.getenv("BOT_GCE_PILOT_EVENT_IDS", "").split(",") if item.strip()}
    if allowed_events and event_id not in allowed_events:
        return None
    return gce_meet_target()


def gce_team_enabled():
    return os.getenv("BOT_GCE_TEAM_ENABLED") == "1" and not public_account_access() and meeting_domain_enabled()


def video_approval_key(owner, config):
    # In per-selection mode a calendar change invalidates this grant.
    return digest(json.dumps([owner.lower(), config.get("scope_revision", "legacy"),
                              sorted(config.get("calendar_ids", []))], separators=(",", ":")))


def video_approved(owner, config, event):
    if (event.get("video_disabled") or not gce_team_enabled() or not is_internal_email(owner) or not config.get("enabled")
            or config.get("consent_mode") != "approved" or event.get("calendar_id") in (None, "browser")
            or event.get("calendar_id") not in config.get("calendar_ids", ())
            or not cloud_entry_allowed(event, owner, config)
            or urlsplit(event.get("join_url") or "").hostname != "meet.google.com"):
        return False
    if (event.get("calendar_excluded") or event.get("manual_desktop") or event.get("status") == "cancelled"
            or ("automatic_approval_scope" in event
                and event["automatic_approval_scope"] != config.get("scope_revision", "legacy"))):
        return False
    return (os.getenv("MEET_TEAM_VIDEO_DEFAULT") == "1"
            or video_approval_key(owner, config) in os.getenv("MEET_VIDEO_SCOPES", "").split(","))


def video_preference_key(event):
    """One negative preference per occurrence, even if invitees see different rosters."""
    if not all(event.get(k) for k in ("ical_uid", "organizer_email", "start")):
        return ""
    original = event.get("desktop_occurrence_start") or event["start"]
    when = datetime.fromisoformat(original.replace("Z", "+00:00")).astimezone(UTC).isoformat()
    return "video-preference/" + digest(json.dumps([event["ical_uid"], event["organizer_email"].lower(), when]))


def save_video_preference(store, email, state, generation, event, enabled):
    """Fail towards audio only if either conditional write is interrupted."""
    key = video_preference_key(event)

    # Read both generations before writing. A stale enable must never clear
    # a more recent audio-only choice, even from the same account.
    choices, gen = store.load(key) if key else (None, 0)
    disabled = set((choices or {}).get("audio_only", []))
    if key and not enabled:
        disabled.add(digest(email))
        store.cas(key, {"audio_only": sorted(disabled)}, gen)
    event["video_disabled"] = not enabled
    store.cas("calendar/" + digest(email), state, generation)
    if key and enabled:
        disabled.discard(digest(email))
        store.cas(key, {"audio_only": sorted(disabled)}, gen)


def capture_meet_video(store, owner, config, event, **load_options):
    """A shared Meet has one recorder. Honor the organizer's exact approved occurrence too."""
    if event.get("video_disabled") or not gce_team_enabled() or not is_internal_email(owner):
        return False
    leader_approved = video_approved(owner, config, event)
    team_default = os.getenv("MEET_TEAM_VIDEO_DEFAULT") == "1"
    key = video_preference_key(event)
    if team_default and not leader_approved:
        return False
    if key:
        try:
            choices, _ = getattr(store, "load_fresh", store.load)(key, **load_options)
            if (choices or {}).get("audio_only"):
                return False
        except Exception:
            return False
    organizer = event.get("organizer_email")
    shared = shared_cloud_capture_key(event)
    if (not (team_default or os.getenv("MEET_VIDEO_SCOPES")) or not organizer or organizer == owner
            or not is_internal_email(organizer) or not shared):
        return leader_approved
    try:
        state, _ = getattr(store, "load_fresh", store.load)("calendar/" + digest(organizer), **load_options)
        other = (state or {}).get("config") or {}
        occurrences = [e for e in (state or {}).get("events", {}).values() if e.get("ical_uid") == event["ical_uid"]
                       and shared_cloud_capture_key(e) == shared]
        if any(e.get("video_disabled") and video_preference_key(e) == key
               for e in (state or {}).get("events", {}).values()):
            return False
        if leader_approved:
            return True
        return any(e.get("status") in {"scheduled", "dispatching", "requesting_entry", "awaiting_admission",
                                       "joined", "recording"}
                   and not e.get("calendar_excluded") and not e.get("manual_desktop")
                   and video_approved(organizer, other, e)
                   for e in occurrences)
    except Exception:
        # A secondary calendar lookup must never break an authorized audio capture.
        return False


def gce_team_target(owner, provider, calendar_backed):
    if provider != "meet" or not calendar_backed or not gce_team_enabled() or not is_internal_email(owner):
        return None
    return gce_meet_target()


def gce_meet_target():
    instance = os.getenv("BOT_GCE_PILOT_INSTANCE", "")
    bucket = os.getenv("BOT_GCE_PILOT_BUCKET", "")
    if (not re.fullmatch(GCE_INSTANCE_PATH, instance)
            or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]", bucket) or bucket == os.getenv("BOT_BUCKET")):
        raise CalendarMeetingError("The Meet host is not configured")
    return instance, bucket


def gce_overflow_instance(primary):
    overflow = os.getenv("BOT_GCE_TEAM_OVERFLOW_INSTANCE", "")
    if (overflow != primary and re.fullmatch(GCE_INSTANCE_PATH, overflow)
            and re.fullmatch(GCE_INSTANCE_PATH, primary)
            and overflow.split("/")[:2] == primary.split("/")[:2]):
        return overflow
    return None


def gce_start(session, instance, request_id, *, allow_stopping=False):
    url = "https://compute.googleapis.com/compute/v1/" + instance
    response = session.get(url, timeout=8)
    response.raise_for_status()
    status = response.json()["status"]
    if status in {"RUNNING", "STAGING", "PROVISIONING"}:
        return status
    if status == "STOPPING" and allow_stopping:
        return
    if status != "TERMINATED":
        raise CalendarProviderError("The Meet host is unavailable")
    try:
        # Distinguish an uncertain accepted start from a definitive denial.
        response = session.post(url + "/start", params={"requestId": request_id}, timeout=8)
    except Exception:
        return
    if response.status_code == 409 or response.status_code >= 500:
        # A concurrent start or lost response can be followed by the same queued work.
        return
    response.raise_for_status()


def gce_event_fingerprint(event):
    return digest(json.dumps([event.get(field) for field in
        ("calendar_id", "join_url", "ical_uid", "organizer_email", "participant_roster", "start", "end")],
        separators=(",", ":"), sort_keys=True))


def current_gce_entry_target(store, record, execution, *, active=False, **load_options):
    """Revalidate the bound occurrence and current consent for this queued execution."""
    if record["output_bucket"] != os.getenv("BOT_BUCKET"):
        return None
    owner = record["owner_email"]
    state, _ = store.load_fresh("calendar/" + digest(owner), **load_options)
    state = state or {}
    event = state.get("events", {}).get(record["event_id"], {})
    config = state.get("config") or {}
    allowed_status = {"dispatching", "requesting_entry", "awaiting_admission"}
    if active:
        allowed_status.update({"joined", "recording"})
    if (event.get("execution_id") != execution or event.get("attempted") is not True
            or event.get("status") not in allowed_status
            or gce_event_fingerprint(event) != record["event_fingerprint"]
            or not cloud_capture_enabled(owner, event["join_url"])):
        return None
    calendar_backed = event["calendar_id"] != "browser"
    if record.get("gce_team") is True:
        target = gce_team_target(owner, record["provider"], calendar_backed)
    else:
        target = gce_pilot_target(owner, record["provider"], record["event_id"])
    # Occupancy is not an admission decision. Never free a live worker because
    # a preference read failed or another guest changed a future setting.
    if not active and record.get("capture_video") and not capture_meet_video(store, owner, config, event, **load_options):
        return None
    if not target or list(target) != record.get("gce_pilot_target"):
        return None
    if not calendar_backed:
        return None if cloud_requires_calendar() else target
    if (config.get("enabled") is not True or event["calendar_id"] not in config.get("calendar_ids", [])
            or record["scope_revision"] != config.get("scope_revision", "legacy")
            or ("automatic_approval_scope" in event and (config.get("consent_mode") != "approved"
                or event["automatic_approval_scope"] != config.get("scope_revision", "legacy")))):
        return None
    if public_account_access() and (not config.get("grant_id") or event.get("reservation_grant") != config["grant_id"]
            or public_grant_id(store, owner, record["owner_id"]) != config["grant_id"]):
        return None
    return target


def track_gce_worker(store, record, execution, *, active):
    if (record.get("gce_team") is not True or not record.get("gce_capture_deadline")
            or not gce_overflow_instance(os.getenv("BOT_GCE_PILOT_INSTANCE", ""))):
        return
    now = datetime.now(UTC).timestamp()
    deadline = datetime.fromisoformat(record["gce_capture_deadline"]).timestamp()
    for _ in range(3):
        current, generation = store.load_fresh(GCE_ACTIVE_KEY, timeout=1)
        current = current or {}
        if (active and current.get(execution) == deadline) or (not active and execution not in current):
            return
        slots = {key: expiry for key, expiry in current.items() if expiry > now and key != execution}
        if active and deadline > now:
            slots[execution] = deadline
        try:
            store.cas(GCE_ACTIVE_KEY, slots, generation, timeout=1)
            return
        except Exception:
            continue


def gce_busy_rooms(store):
    slots, _ = store.load_fresh(GCE_ACTIVE_KEY, timeout=1)
    now = datetime.now(UTC)
    rooms = []
    for execution, deadline in (slots or {}).items():
        if deadline <= now.timestamp():
            continue
        record, _ = store.load_fresh("executions/" + execution, timeout=1)
        status = (record or {}).get("status")
        if status == "requesting_entry" and now >= datetime.fromisoformat(record["entry_deadline"]):
            continue
        if (record and record.get("gce_team") is True and record.get("gce_room")
                and status in {"requesting_entry", "awaiting_admission", "joined", "recording"}
                and current_gce_entry_target(store, record, execution, active=True, timeout=1)):
            rooms.append(record["gce_room"])
            if len(rooms) == 2:
                break
    return rooms


def sync_bot_event_status(store, record, execution, status, **load_options):
    owner_key = "calendar/" + digest(record["owner_email"])
    for _ in range(3):
        state, gen = store.load(owner_key, **load_options)
        event = (state or {}).get("events", {}).get(record["event_id"])
        if not event:
            return
        pre_entry = {"requesting_entry", "awaiting_admission"}
        if record.get("gce_pilot") is True and (event.get("execution_id") != execution
                or event.get("attempted") is not True or event.get("status") == "cancelled"
                or (status in pre_entry and event.get("status") not in pre_entry | {"dispatching"})
                or gce_event_fingerprint(event) != record["event_fingerprint"]):
            # A stale worker callback cannot restore a revoked entry or an edited occurrence.
            return
        event["status"] = status
        event["execution_id"] = execution
        event.pop("launch_uncertain", None)
        try:
            store.cas(owner_key, state, gen, **load_options)
            return
        except Exception:
            continue


def reconcile_gce_team_queue(store):
    if not gce_team_enabled():
        return
    from google.cloud import storage
    instance, queue_name = gce_meet_target()
    storage_client = storage.Client()
    queue = storage_client.bucket(queue_name)
    cursor_key = "gce-team-queue/cursor"
    cursor, cursor_generation = store.load(cursor_key, timeout=1)
    after = (cursor or {}).get("after", "")
    prefix = "ready/"
    if not isinstance(after, str) or not after.startswith(prefix):
        after = ""
    limit = 25
    markers = list(queue.list_blobs(prefix=prefix, start_offset=after + "\0" if after else prefix,
                                    max_results=limit + 1, page_size=limit + 1, timeout=2, retry=None))
    overflow = gce_overflow_instance(instance)
    busy_rooms = gce_busy_rooms(store) if overflow and markers else []
    wake = None
    wake_overflow = None
    handoff = None
    next_after = ""
    sweep_deadline = time.monotonic() + 6
    for index, marker in enumerate(markers):
        if index == limit or time.monotonic() >= sweep_deadline:
            break
        next_after = marker.name
        match = re.fullmatch(r"ready/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.json", marker.name)
        if not match:
            continue
        execution = match[1]
        key = "executions/" + execution
        record, generation = store.load_fresh(key, timeout=1)
        if (not record or record.get("gce_team") is not True or record.get("status") != "requesting_entry"
                or not current_gce_entry_target(store, record, execution, timeout=1)):
            continue
        now = datetime.now(UTC)
        entry_deadline = datetime.fromisoformat(record["entry_deadline"])
        expired = now >= entry_deadline
        try:
            wait = now - datetime.fromisoformat(record.get("created_at"))
        except (TypeError, ValueError):
            wait = timedelta(0)
        delayed = not expired and wait >= GCE_QUEUE_WAIT_WARNING
        can_overflow = (len(busy_rooms) == 1 and not wake_overflow and record.get("gce_room")
                        and record["gce_room"] != busy_rooms[0] and wait >= GCE_OVERFLOW_GRACE)
        if wake and not expired and not can_overflow and not delayed and not record.get("auth_handoff"):
            continue
        lock = storage_client.bucket(record["output_bucket"]).blob(record["output_prefix"] + "execution.lock")
        if lock.exists(timeout=1, retry=None):
            continue
        if delayed:
            checked_at = datetime.now(UTC)
            try:
                opens_at = datetime.fromisoformat(record.get("started_at")) - timedelta(seconds=ENTRY_LEAD_SECONDS)
                window_open = opens_at <= checked_at < entry_deadline
            except (TypeError, ValueError):
                window_open = False
            if window_open:
                remaining = entry_deadline - checked_at
                logging.getLogger(__name__).warning(
                    "Meet queue entry delayed execution=%s wait_seconds=%d remaining_seconds=%d overflow_configured=%s",
                    execution, wait.total_seconds(), remaining.total_seconds(), bool(overflow),
                )
        if expired:
            record.update(status="failed", failure=CLOUD_QUEUE_EXPIRED_DETAIL,
                          failure_category="startup", failure_code=CLOUD_QUEUE_EXPIRED,
                          local_fallback_allowed=True, stop_reason="startup", failed_at=now.isoformat())
            store.cas(key, record, generation, timeout=1)
            logging.getLogger(__name__).warning(
                "Meet queue entry expired execution=%s entry_deadline=%s overflow_configured=%s",
                execution, record["entry_deadline"], bool(overflow),
            )
            sync_bot_event_status(store, record, execution, "failed", timeout=1)
        elif record.get("auth_handoff") and overflow:
            handoff = handoff or execution
        else:
            wake = wake or execution
            if can_overflow:
                wake_overflow = execution
    else:
        next_after = ""
    if handoff:
        pending, _ = store.load_fresh("executions/" + handoff, timeout=1)
        if (pending and pending.get("status") == "requesting_entry" and pending.get("auth_handoff")
                and datetime.now(UTC) < datetime.fromisoformat(pending["entry_deadline"])
                and current_gce_entry_target(store, pending, handoff, timeout=1)):
            gce_start(cloud_session(), overflow, str(uuid.uuid4()), allow_stopping=True)
    if wake:
        pending, _ = store.load_fresh("executions/" + wake, timeout=1)
        if (pending and pending.get("status") == "requesting_entry"
                and datetime.now(UTC) < datetime.fromisoformat(pending["entry_deadline"])
                and current_gce_entry_target(store, pending, wake, timeout=1)):
            # A previous start request can have succeeded before an idle shutdown.
            session = cloud_session()
            status = gce_start(session, instance, str(uuid.uuid4()), allow_stopping=True)
            if status == "RUNNING" and wake_overflow:
                pending, _ = store.load_fresh("executions/" + wake_overflow, timeout=1)
                if (pending and pending.get("status") == "requesting_entry"
                        and datetime.now(UTC) < datetime.fromisoformat(pending["entry_deadline"])
                        and current_gce_entry_target(store, pending, wake_overflow, timeout=1)):
                    busy_rooms = gce_busy_rooms(store)
                    lock = storage_client.bucket(pending["output_bucket"]).blob(pending["output_prefix"] + "execution.lock")
                    if len(busy_rooms) == 1 and pending["gce_room"] != busy_rooms[0] and not lock.exists(timeout=1, retry=None):
                        gce_start(session, overflow, str(uuid.uuid4()), allow_stopping=True)
    if next_after != after:
        store.cas(cursor_key, {"after": next_after}, cursor_generation, timeout=1)


def desktop_local_first_enabled(owner):
    # A ready Mac is not a request to replace the bot. Allow older self-hosted
    # installations to restore their prior policy only by explicit configuration.
    return (os.getenv("REEL_LEGACY_DESKTOP_FIRST") == "1"
            and organization_desktop(owner) and bool(effective_cloud_providers(owner))
            and bool(os.getenv("BOT_JOB_NAME") and os.getenv("BOT_BUCKET") and os.getenv("CALENDAR_TASK_QUEUE")))


def desktop_readiness_key(owner, event):
    return "desktop-ready/" + digest(desktop_entry_key(owner, event))


def mark_desktop_ready(store, owner, event, now, *, defer_until=None):
    key = desktop_readiness_key(owner, event)
    now = now.timestamp()
    for _ in range(3):
        current, generation = store.load(key, timeout=2)
        current = current or {}
        if defer_until is None:
            if current.get("ready_until", 0) > now + DESKTOP_READY_SECONDS / 2:
                return
            updated = {**current, "ready_until": now + DESKTOP_READY_SECONDS}
        else:
            if current.get("deferred_until", 0) >= defer_until:
                return
            if current.get("ready_until", 0) <= now:
                return False
            updated = {**current, "deferred_until": defer_until}
        try:
            store.cas(key, updated, generation, timeout=2)
        except Exception:
            continue
        return
    raise CalendarProviderError("Could not confirm desktop availability")


def desktop_preference(store, owner, event, now):
    # Honor reservations already made before a policy change.
    lease, _ = store.load(desktop_entry_key(owner, event), timeout=2)
    if lease and not lease.get("execution_id"):
        if lease.get("status") in {"begun", "denied"}:
            return lease["status"], None
        if lease.get("status") == "reserved" and lease.get("expires_at", 0) > now.timestamp():
            # Round up so an early delivery cannot consume the sole retry while
            # the previous lease is still valid.
            expiry = datetime.fromtimestamp(int(lease["expires_at"]) + 1, UTC)
            return "reserved", expiry
    if not desktop_local_first_enabled(owner):
        return None, None
    start = datetime.fromisoformat(event["start"].replace("Z", "+00:00"))
    fallback_at = start + timedelta(seconds=LOCAL_FIRST_GRACE_SECONDS)
    if now < fallback_at and mark_desktop_ready(store, owner, event, now, defer_until=fallback_at.timestamp()) is not False:
        return "preferred", fallback_at
    return None, None


class DesktopClaimConflict(CalendarMeetingError):
    status = 409

    def __init__(self, message, *, retryable=False):
        super().__init__(message)
        self.retryable = retryable


def update_desktop_claim(store, key, binding, action, end, *, clock=None):
    """Only a live reservation may start, and only its owner can release it."""
    for _ in range(3):
        existing, generation = store.load(key, timeout=2)
        current = existing or {}
        own = bool(current and all(current.get(name) == value for name, value in binding.items()))
        if current.get("execution_id"):
            raise DesktopClaimConflict("This meeting is assigned to a cloud recorder")
        now = (clock() if clock else datetime.now(UTC)).timestamp()
        begun = current.get("status") == "begun"
        reserved = current.get("status") == "reserved" and current["expires_at"] > now
        if current.get("status") == "denied":
            if own and action == "deny":
                return "denied"
            raise DesktopClaimConflict("The host already denied entry for this meeting")
        if action == "reserve":
            if own and (begun or reserved):
                return current["status"]
            if own or begun or reserved:
                raise DesktopClaimConflict("This meeting already has a recorder" if begun or reserved else
                                           "The recording reservation is no longer valid", retryable=reserved)
            expiry = min(now + DESKTOP_RESERVATION_SECONDS, end.timestamp())
            if expiry <= now:
                raise DesktopClaimConflict("This meeting is no longer available for recording")
            updated = {**binding, "status": "reserved", "expires_at": expiry}
        elif action == "begin":
            if own and begun:
                return "begun"
            if not own or not reserved:
                raise DesktopClaimConflict("The recording reservation is no longer valid", retryable=reserved)
            updated = {**binding, "status": "begun"}
        elif action == "deny":
            if not own or not reserved:
                raise DesktopClaimConflict("The recording reservation is no longer valid")
            updated = {**binding, "status": "denied"}
        else:
            if own and current.get("status") == "released":
                return "released"
            if current and not own:
                raise DesktopClaimConflict("The recording reservation belongs to another attempt")
            # An aborted request can be released before its reserve reaches the store.
            updated = {**binding, "status": "released"}
        try:
            store.cas(key, updated, generation, timeout=2)
        except Exception:
            # A racing writer or lost response is resolved from the same key.
            continue
        return updated["status"]
    raise CalendarProviderError("Could not confirm the recording reservation. Try again.")


def update_hybrid_claim(store, owner, event, binding, action, end):
    # All calendar copies for this account compete on the owner key. The second
    # key coordinates verified shared invitations across accounts when available.
    owner_key = "desktopowner/" + owner_occurrence(owner, event)
    entry_key = desktop_entry_key(owner, event)
    existing, _ = store.load(owner_key)
    if existing and existing.get("claim_id") == binding["claim_id"]:
        saved_key = existing.get("entry_key")
        if action == "begin" and saved_key != entry_key:
            raise DesktopClaimConflict("The calendar invitation changed before recording")
        entry_key = saved_key or entry_key
    scoped = {**binding, "entry_key": entry_key}
    if action == "reserve":
        update_desktop_claim(store, owner_key, scoped, action, end)
        try:
            return update_desktop_claim(store, entry_key, binding, action, end)
        except CalendarMeetingError:
            update_desktop_claim(store, owner_key, scoped, "release", end)
            raise
    if action == "release":
        try:
            update_desktop_claim(store, entry_key, binding, action, end)
        finally:
            update_desktop_claim(store, owner_key, scoped, action, end)
        return "released"
    if action == "deny":
        update_desktop_claim(store, entry_key, binding, action, end)
        update_desktop_claim(store, owner_key, scoped, action, end)
        return "denied"
    update_desktop_claim(store, entry_key, binding, action, end)
    try:
        return update_desktop_claim(store, owner_key, scoped, action, end)
    except CalendarMeetingError:
        update_desktop_claim(store, entry_key, binding, "release", end)
        raise


def cloud_session(*, refresh_timeout=None):
    import google.auth
    from google.auth.transport.requests import AuthorizedSession
    credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    return AuthorizedSession(credentials, refresh_timeout=refresh_timeout,
                             max_refresh_attempts=0 if refresh_timeout else 2)


class CloudTasks:
    def for_sweep(self, credentials):
        from google.auth.transport.requests import AuthorizedSession
        result = CloudTasks()
        result.sweep_session = AuthorizedSession(credentials, refresh_timeout=1, max_refresh_attempts=0)
        return result

    def schedule(self, owner_hash, event_id, occurrence_start, task_generation=None, *, desktop_retry_at=None):
        queue = os.environ["CALENDAR_TASK_QUEUE"]
        original = datetime.fromisoformat(occurrence_start.replace("Z", "+00:00")) - timedelta(seconds=DISPATCH_LEAD_SECONDS)
        dispatch_at = desktop_retry_at or original
        timing = ":desktop:" + dispatch_at.isoformat() if desktop_retry_at else ":lead" + str(DISPATCH_LEAD_SECONDS)
        name = queue + "/tasks/reel-" + digest(owner_hash + event_id + occurrence_start + (task_generation or "") + timing)
        body = {"owner_hash": owner_hash, "event_id": event_id, "start": occurrence_start}
        if desktop_retry_at:
            body["desktop_retry"] = True
        if task_generation:
            body["task_generation"] = task_generation
        task = {"name": name, "scheduleTime": dispatch_at.astimezone(UTC).isoformat().replace("+00:00", "Z"),
                "httpRequest": {
            "url": os.environ["MEETING_SERVICE_URL"] + "/internal/calendar/due",
            "httpMethod": "POST", "headers": {"Content-Type": "application/json"},
            "body": base64.b64encode(json.dumps(body).encode()).decode(),
            "oidcToken": {"serviceAccountEmail": os.environ["INTERNAL_SERVICE_ACCOUNT"],
                          "audience": os.environ["MEETING_SERVICE_URL"]}}}
        response = cloud_session().post("https://cloudtasks.googleapis.com/v2/" + queue + "/tasks",
                                       json={"task": task}, timeout=20)
        if response.status_code != 409:
            response.raise_for_status()
        return name

    def schedule_processing(self, execution, *, timeout=10, delay_seconds=0):
        queue = os.environ["PROCESSING_TASK_QUEUE"]
        task = {"dispatchDeadline": "600s", "httpRequest": {
            "url": os.environ["MEETING_SERVICE_URL"] + "/internal/bot/process",
            "httpMethod": "POST", "headers": {"Content-Type": "application/json"},
            "body": base64.b64encode(json.dumps({"execution_id": execution}).encode()).decode(),
            "oidcToken": {"serviceAccountEmail": os.environ["INTERNAL_SERVICE_ACCOUNT"],
                          "audience": os.environ["MEETING_SERVICE_URL"]}}}
        if delay_seconds:
            task["scheduleTime"] = (datetime.now(UTC) + timedelta(seconds=delay_seconds)).isoformat().replace('+00:00', 'Z')
        session = self.sweep_session if timeout == 1 else cloud_session()
        response = session.post("https://cloudtasks.googleapis.com/v2/" + queue + "/tasks",
                                json={"task": task}, timeout=timeout)
        response.raise_for_status()
        return response.json().get("name", "")


def has_recovery_media(record):
    return any(record.get("artifacts", {}).get(name) is True for name in RECOVERY_ASSETS)


def processing_allowed(record):
    return bool(record and (record.get("status") == "completed"
                           or (record.get("status") == "failed" and record.get("recover_partial") is True)))


def approved_video(record, execution):
    return (record.get("capture_video") is True and record.get("provider") == "meet"
            and record.get("gce_team") is True and record.get("gce_pilot") is True
            and record.get("execution_id") == execution and record.get("output_bucket") == os.getenv("BOT_BUCKET")
            and record.get("output_prefix") == "reel-meetings/bot/" + digest(record["owner_id"]) + "/" + execution + "/")


def bind_video_generation(record, *, timeout=10, receipt=None):
    from google.cloud import storage
    video = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + "recording.mp4")
    video.reload(timeout=timeout, retry=None)
    if not video.generation or not video.size or video.content_type != "video/mp4":
        raise ValueError("Video unavailable")
    if receipt and (receipt["size_bytes"] != video.size or receipt["md5"] != video.md5_hash):
        raise ValueError("Video receipt mismatch")
    generation = int(video.generation)
    if record.get("video_generation") and record["video_generation"] != generation:
        raise ValueError("Video generation changed")
    record["video_generation"] = generation
    record.setdefault("artifacts", {})["recording.mp4"] = True
    record.pop("video_lookup_pending", None)


def enqueue_processing(store, execution, scheduler, *, bounded=False, now=None):
    key = "executions/" + execution
    options = {"timeout": 1} if bounded else {}
    record, generation = store.load(key, **options)
    if (bounded and record and record.get("video_lookup_pending") is True
            and approved_video(record, execution) and processing_allowed(record)):
        try:
            bind_video_generation(record, timeout=1)
            store.cas(key, record, generation, **options)
        except Exception:
            # A video lookup or CAS race must never delay the audio outbox.
            pass
    slack_retry = bool(record and record.get("processing_status") == "delivered" and record.get("slack_retry_pending"))
    copy_retry = bool(record and record.get("attendee_copy_pending"))
    if (not processing_allowed(record) or not record.get("processing_enqueue_needed")
            or (record.get("processing_status") in PROCESSING_TERMINAL_STATES and not (slack_retry or copy_retry))):
        return False
    step = record.get("processing_step", 0)
    schedule_options = {"timeout": 1} if bounded else {}
    if record.get("processing_status") in PROCESSING_TERMINAL_STATES:
        now = time.time() if now is None else now
        delays = []
        if slack_retry:
            delays.append(60)
        if copy_retry:
            delays.append(max(1, int(record.get("attendee_copy_not_before", now) - now + 1)))
        if delays:
            schedule_options["delay_seconds"] = min(delays)
    scheduler.schedule_processing(execution, **schedule_options)
    # Do not clear a later stage's outbox when its task ran concurrently.
    current, generation = store.load(key, **options)
    if (current and current.get("processing_enqueue_needed")
            and current.get("processing_step", 0) == step
            and current.get("recovery_audio_name") == record.get("recovery_audio_name")
            and current.get("slack_retry_attempts", 0) == record.get("slack_retry_attempts", 0)
            and current.get("attendee_copy_attempts", 0) == record.get("attendee_copy_attempts", 0)):
        current["processing_enqueue_needed"] = False
        try:
            store.cas(key, current, generation, **options)
        except Exception:
            # A duplicate task is safe; a missing task is not.
            pass
    return True


def reconcile_processing(store, scheduler, *, clock=time.monotonic):
    """Advance a bounded, cyclic cursor; failures are revisited after wraparound."""
    deadline = clock() + 35
    store = store.for_sweep()
    if isinstance(scheduler, CloudTasks):
        scheduler = scheduler.for_sweep(store.bucket.client._credentials)
    prefix = store.prefix + "/executions/" if store.prefix else "executions/"
    cursor_key = "processing-sweep/cursor"
    cursor, generation = store.load(cursor_key, timeout=1)
    start = (cursor or {}).get("after", "")
    if not isinstance(start, str) or (start and not start.startswith(prefix)):
        start = ""
    iterator = store.bucket.list_blobs(prefix=prefix, start_offset=start + "\0" if start else prefix,
                                      max_results=50, page_size=50, timeout=1, retry=None)
    queued, failed, scanned, last = 0, 0, 0, start
    exhausted = True
    for blob in iterator:
        # Reserve time for one enqueue's bounded calls and the cursor write.
        if clock() + 20 >= deadline:
            exhausted = False
            break
        last = blob.name
        scanned += 1
        execution = blob.name.rsplit("/", 1)[-1].removesuffix(".json")
        try:
            if str(uuid.UUID(execution)) != execution:
                continue
            if enqueue_processing(store, execution, scheduler, bounded=True):
                queued += 1
        except Exception:
            failed += 1
    if scanned == 50:
        exhausted = False
    # CAS prevents overlapping sweeps from moving a newer cursor backwards.
    try:
        store.cas(cursor_key, {"after": "" if exhausted else last}, generation, timeout=1)
    except Exception:
        pass
    return queued, failed


def bind_audio_generation(record):
    from google.cloud import storage
    blob = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + "system-audio.wav")
    blob.reload(timeout=10)
    if not blob.generation or not blob.size:
        raise CalendarMeetingError("Recording audio is unavailable")
    return int(blob.generation)


def bind_captions_generation(record):
    """Optional private sidecar; pin absence too so retries cannot adopt new names."""
    from google.cloud import storage
    try:
        blob = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + "captions.json")
        blob.reload(timeout=10)
        if blob.generation and 0 < blob.size <= 2 * 1024 * 1024:
            return int(blob.generation)
    except Exception:
        pass
    return 0


def public_grant_id(store, owner, uid):
    from public_calendar_oauth import PublicCalendarOAuth
    return PublicCalendarOAuth(store).grant_id(owner, uid) if PublicCalendarOAuth.configured() else None


class BotDispatcher:
    def __init__(self, store, clock=None):
        self.store = store
        self.clock = clock or (lambda: datetime.now(UTC))

    def __call__(self, owner, event):
        if not cloud_capture_enabled(owner, event.get("join_url")):
            raise CalendarMeetingError("Open Reel on your computer to join and capture this meeting")
        state, _ = self.store.load("calendar/" + digest(owner))
        config = (state or {}).get("config") or {}
        saved = (state or {}).get("events", {}).get(event.get("id"))
        if not saved or saved.get("join_url") != event.get("join_url"):
            raise CalendarMeetingError("Cloud capture requires an approved calendar occurrence")
        calendar_backed = saved.get("calendar_id") != "browser"

        def entry_allowed(current, selection):
            if (not current or current.get("status") != "dispatching" or current.get("attempted") is not True
                    or any(current.get(key) != saved.get(key) for key in
                           ("calendar_id", "join_url", "ical_uid", "organizer_email", "participant_roster"))):
                return False
            if public_account_access():
                expected = current.get("reservation_grant")
                if (not expected or selection.get("grant_id") != expected
                        or selection.get("scope_revision") != current.get("reservation_scope")
                        or public_grant_id(self.store, owner, selection.get("owner_uid")) != expected):
                    return False
            if "automatic_approval_scope" in current and (selection.get("consent_mode") != "approved"
                    or selection.get("scope_revision", "legacy") != current["automatic_approval_scope"]):
                return False
            if gce_target and (selection.get("scope_revision", "legacy") != config.get("scope_revision", "legacy")
                    or gce_event_fingerprint(current) != gce_event_fingerprint(saved)):
                return False
            if calendar_backed:
                return selection.get("enabled") is True and current.get("calendar_id") in selection.get("calendar_ids", [])
            return not cloud_requires_calendar()

        url = canonical_join_url(event["join_url"])[0]
        host = urlsplit(url).hostname
        provider = "meet" if host == "meet.google.com" else "teams" if host in {"teams.microsoft.com", "teams.live.com"} else "zoom"
        team_mode = os.getenv("BOT_GCE_TEAM_ENABLED") == "1"
        gce_target = (gce_team_target(owner, provider, calendar_backed) if team_mode
                      else gce_pilot_target(owner, provider, event["id"]))
        if not entry_allowed(saved, config):
            raise CalendarMeetingError("Cloud capture requires an approved calendar occurrence")
        shared = bool(not public_account_access() and calendar_backed and saved.get("ical_uid")
                      and saved.get("organizer_email") and saved.get("participant_roster"))
        identity = (state or {}).get("identity") or (state or {}).get("config") or {}
        owner_uid = identity.get("owner_uid")
        if not owner_uid:
            raise CalendarMeetingError("Calendar owner identity is unavailable")
        execution = str(uuid.uuid4())
        meeting_id = str(uuid.uuid5(uuid.NAMESPACE_URL, owner_uid + ":" + event["id"]))
        prefix = "reel-meetings/bot/" + digest(owner_uid) + "/" + execution + "/"
        token = secrets.token_urlsafe(48)
        now = self.clock()
        end = datetime.fromisoformat(event["end"].replace("Z", "+00:00"))
        start = datetime.fromisoformat(event["start"].replace("Z", "+00:00"))
        # Other recorders may take over this occurrence shortly after its end.
        claim_deadline = min(end + timedelta(minutes=5), now + timedelta(hours=3))
        # The recorder itself may follow an overrunning meeting; it leaves on
        # its own once the room is empty or quiet.
        capture_deadline = min(end + OVERRUN_ALLOWANCE, now + timedelta(hours=3))
        max_duration = max(60, min(10800, int((end - now + OVERRUN_ALLOWANCE).total_seconds())))
        output_bucket = os.environ["BOT_BUCKET"]
        if gce_target and end <= now:
            raise CalendarMeetingError("The Meet entry window has expired")
        shared_key, leader = "", True
        recovered_execution = None
        if calendar_backed:
            entry_key = desktop_entry_key(owner, saved)
            if shared:
                shared_key = entry_key
            claim = {"execution_id": execution, "owner_hash": digest(owner), "event_id": event["id"],
                     "capture_deadline": claim_deadline.isoformat()}
            owner_key = "desktopowner/" + owner_occurrence(owner, saved)
            existing_owner, _ = self.store.load(owner_key)
            established = (existing_owner or {}).get("cloud_event") == event["id"] and existing_owner.get("status") == "begun"
            if established and existing_owner.get("entry_key") != entry_key:
                raise CalendarMeetingError("The invitation changed after this recorder began")
            if not established:
                owner_binding = {"cloud_event": event["id"], "entry_key": entry_key, "claim_id": execution}
                try:
                    update_desktop_claim(self.store, owner_key, owner_binding, "reserve", end, clock=self.clock)
                except DesktopClaimConflict as error:
                    if (existing_owner or {}).get("status") == "denied":
                        raise DesktopEntryDenied("The host already denied entry for this meeting") from error
                    raise DesktopEntryInProgress("Another recorder has reserved this meeting") from error
            try:
                generation = 0
                for _ in range(3):
                    try:
                        self.store.cas(entry_key, claim, generation)
                        break
                    except Exception:
                        existing, generation = self.store.load(entry_key)
                        if not existing:
                            raise
                        if existing.get("execution_id"):
                            leader = existing["execution_id"] == execution
                            if not leader and not shared:
                                if existing.get("owner_hash") != digest(owner) or existing.get("event_id") != event["id"]:
                                    raise CalendarMeetingError("This occurrence already has a recorder")
                                # A retried private dispatch can recover only its own event's execution.
                                recovered_execution = existing["execution_id"]
                            break
                        if existing.get("status") == "denied":
                            raise DesktopEntryDenied("The host already denied entry for this meeting")
                        if (existing.get("status") == "begun" or
                                (existing.get("status") == "reserved" and existing.get("expires_at", 0) > now.timestamp())):
                            raise DesktopEntryInProgress("A Mac has reserved this meeting")
                        # An expired or explicitly released desktop reservation is available to the cloud.
                else:
                    raise CalendarProviderError("Could not confirm meeting ownership")
                if not established:
                    update_desktop_claim(self.store, owner_key, owner_binding, "begin", end, clock=self.clock)
            except Exception:
                if not established:
                    update_desktop_claim(self.store, owner_key, owner_binding, "release", end, clock=self.clock)
                raise
        for _ in range(3):
            state, generation = self.store.load("calendar/" + digest(owner))
            current = (state or {}).get("events", {}).get(event["id"])
            latest_config = (state or {}).get("config") or {}
            if not entry_allowed(current, latest_config):
                raise CalendarMeetingError("Meeting approval was revoked")
            if shared_key:
                current["shared_claim"] = shared_key
            if leader or recovered_execution:
                current["execution_id"] = recovered_execution or execution
            try:
                self.store.cas("calendar/" + digest(owner), state, generation)
                break
            except Exception:
                if _ == 2:
                    raise
        if not leader:
            return {"status": "requesting_entry"}
        payload = {"execution_id": execution, "owner_id": owner_uid, "provider": provider,
                   "meeting_url": url, "display_name": "Notetaker AI - recording",
                   "consent": {"confirmed": True}, "callback_url": os.environ["MEETING_SERVICE_URL"] + "/internal/bot/status",
                   "callback_token": token, "output_bucket": output_bucket, "output_prefix": prefix,
                   "max_duration_seconds": max_duration, "admission_timeout_seconds": 900,
                   "capture_deadline": capture_deadline.isoformat(), "scheduled_end": end.isoformat(),
                   "join_not_before": (start - timedelta(seconds=ENTRY_LEAD_SECONDS)).isoformat()}
        attendees = saved["participant_roster"] if shared else event["attendees"]
        record = {"execution_id": execution, "owner_id": owner_uid, "owner_email": owner,
                  "provider": provider,
                  "event_id": event["id"], "meeting_id": meeting_id, "title": event["title"],
                  "started_at": event["start"], "attendees": attendees, "status": "requesting_entry",
                  "callback_hash": digest(token), "output_prefix": prefix, "output_bucket": output_bucket,
                  "created_at": now.isoformat(), "notion_status": "pending"}
        if gce_target:
            entry_deadline = min(end, capture_deadline, now + timedelta(minutes=20)).isoformat()
            payload.update(gce_pilot=True, entry_deadline=entry_deadline)
            record.update(gce_pilot=True, gce_team=team_mode, entry_deadline=entry_deadline,
                          gce_pilot_target=list(gce_target),
                          event_fingerprint=gce_event_fingerprint(saved), scope_revision=config.get("scope_revision", "legacy"))
            if team_mode:
                if capture_meet_video(self.store, owner, config, saved):
                    payload["capture_video"] = record["capture_video"] = True
                    payload["consent"]["video"] = True
                    payload["display_name"] = "Notetaker AI - recording audio and video"
                record.update(gce_room=digest(urlsplit(url).path.rstrip("/")),
                              gce_capture_deadline=capture_deadline.isoformat())
        attendee_names = current.get("attendee_names", {})
        if attendee_names:
            attendee_emails = {email.strip().lower() for email in attendees}
            record["attendee_names"] = {email: name for email, name in attendee_names.items() if email in attendee_emails}
        self.store.cas("executions/" + execution, record, 0)
        from google.cloud import storage
        storage_client = storage.Client()
        blob = storage_client.bucket(output_bucket).blob(prefix + "payload.json")
        blob.upload_from_string(json.dumps(payload), content_type="application/json", if_generation_match=0)
        load = getattr(self.store, "load_fresh", self.store.load)
        latest, _ = load("calendar/" + digest(owner))
        latest = latest or {}
        if not entry_allowed(latest.get("events", {}).get(event["id"]), latest.get("config") or {}):
            raise CalendarMeetingError("Meeting approval was revoked")
        if gce_target:
            if not team_mode:
                gce_start(cloud_session(), gce_target[0], execution)
                latest, _ = load("calendar/" + digest(owner))
                latest = latest or {}
                if not entry_allowed(latest.get("events", {}).get(event["id"]), latest.get("config") or {}):
                    raise CalendarMeetingError("Meeting approval was revoked")
            marker = {"execution_id": execution, "owner_hash": digest(owner_uid), "entry_deadline": entry_deadline}
            storage_client.bucket(gce_target[1]).blob("ready/" + execution + ".json").upload_from_string(
                json.dumps(marker), content_type="application/json", if_generation_match=0, timeout=10)
            if team_mode:
                try:
                    latest, _ = load("calendar/" + digest(owner))
                    latest = latest or {}
                    if entry_allowed(latest.get("events", {}).get(event["id"]), latest.get("config") or {}):
                        gce_start(cloud_session(), gce_target[0], execution, allow_stopping=True)
                except Exception:
                    logging.getLogger(__name__).warning("Meet host start is pending; calendar sync will reconcile")
            return {"status": "requesting_entry"}
        job = os.environ["BOT_JOB_NAME"]
        try:
            response = cloud_session().post("https://run.googleapis.com/v2/" + job + ":run", json={
                "overrides": {"containerOverrides": [{"env": [{"name": "BOT_PAYLOAD_GCS_URI",
                    "value": "gs://" + os.environ["BOT_BUCKET"] + "/" + prefix + "payload.json"}]}]}}, timeout=30)
        except Exception:
            # Transport failure does not prove that Cloud Run rejected the job.
            return {"status": "requesting_entry"}
        # A failed/uncertain request consumes the occurrence's sole attempt. Never
        # submit another execution just because a response was lost.
        if response.status_code >= 500:
            return {"status": "requesting_entry"}
        response.raise_for_status()
        try:
            operation = response.json()
        except (ValueError, TypeError):
            return {"status": "requesting_entry"}
        for _ in range(3):
            try:
                record, generation = self.store.load("executions/" + execution)
                record["operation_name"] = operation.get("name", "")
                self.store.cas("executions/" + execution, record, generation)
                break
            except Exception:
                # Once accepted, a receipt race must never make a retry eligible.
                continue
        return {"status": "requesting_entry"}


def _parse_join_end(event):
    try:
        return datetime.fromisoformat(str(event.get("end", "")).replace("Z", "+00:00"))
    except ValueError:
        return datetime.min.replace(tzinfo=UTC)


class _RequestReadCache:
    """Within one request, read each state object once. Writes go to the store and forget the cached copy."""

    def __init__(self, store):
        self._store = store
        self._cache = {}

    def load(self, key, **kwargs):
        import copy
        if key not in self._cache:
            self._cache[key] = self._store.load(key, **kwargs)
        state, generation = self._cache[key]
        return copy.deepcopy(state), generation

    def load_fresh(self, key, **kwargs):
        self._cache.pop(key, None)
        return self.load(key, **kwargs)

    def cas(self, key, *args, **kwargs):
        self._cache.pop(key, None)
        return self._store.cas(key, *args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._store, name)


ORG_ENROLL_INTERVAL = timedelta(hours=1)


def org_auto_enroll_domain():
    """The company domain whose people get the bot without signing up, or ''."""
    from reel_organization import organization_domain
    domain = organization_domain()
    wanted = os.getenv("MEETING_ORG_AUTO_ENROLL", "").strip().lower()
    return domain if domain and wanted == domain and not public_account_access() else ""


def _workspace_attendee_names(missing, known):
    """Read opted-in workspace spelling hints. Never open a conversation."""
    if (os.getenv("MEETING_SLACK_ROSTER_FALLBACK", "").lower() != "true"
            or not missing or len(missing) > 25):
        return {}
    from collections import Counter
    from speaker_alignment import _valid_display_field, roster_name_key
    try:
        from canonical_delivery.app import configured_slack_recaps
        slack = configured_slack_recaps()
        if not slack:
            return {}
        deadline = time.monotonic() + 15
        profiles = {}
        for email in missing:
            if time.monotonic() >= deadline:
                return {}  # An incomplete pass may miss a duplicate name.
            name = slack.workspace_name(email)
            if _valid_display_field(name, 80) and roster_name_key(name):
                profiles[email] = name
    except Exception as exc:
        logging.getLogger(__name__).warning("Workspace name lookup unavailable (%s, HTTP %s)", *cloud_error_status(exc))
        return {}
    counts = Counter(roster_name_key(name) for name in [*known, *profiles.values()])
    return {email: name for email, name in profiles.items() if counts[roster_name_key(name)] == 1}


def directory_attendee_names(record, event, attendee_names):
    """Best-effort display names for missing, internal, calendar-backed invitees."""
    admin = os.getenv("MEETING_DIRECTORY_ADMIN", "").strip().lower()
    if (public_account_access() or record.get("provider") != "meet"
            or not is_internal_email(admin) or not is_internal_email(record.get("owner_email"))
            or not event.get("provider_event_id") or event.get("calendar_id") in (None, "browser")
            or not isinstance(record.get("attendees"), list)
            or (attendee_names is not None and not isinstance(attendee_names, dict))):
        return None
    roster = event.get("participant_roster", event.get("attendees"))
    if not isinstance(roster, list):
        return None
    invited = {email.lower() for email in roster if is_internal_email(email)}
    known = {email.lower() for email in (attendee_names or {}) if isinstance(email, str)}
    execution_invitees = {email.lower() for email in record["attendees"] if is_internal_email(email)}
    missing = sorted((execution_invitees & invited) - known)
    if not missing or len(missing) > 100:
        return None

    matches, excluded = {}, set()
    try:
        import httplib2
        from google_auth_httplib2 import AuthorizedHttp, Request
        from googleapiclient.discovery import build
        from speaker_alignment import _valid_display_field

        # Some internal installations already delegate the Directory user
        # scope to this principal. Never escalate after a failed refresh.
        scope = "admin.directory.user.readonly"
        if os.getenv("MEETING_DIRECTORY_EXISTING_USER_GRANT") == "1":
            scope = "admin.directory.user"
        credentials = GoogleCalendarFactory._credentials(
            ["https://www.googleapis.com/auth/" + scope]).with_subject(admin)
        transport = httplib2.Http(timeout=6)
        # Refresh through the same timeout-bounded transport before the batch.
        credentials.refresh(Request(transport))
        with_auth = AuthorizedHttp(credentials, http=transport, max_refresh_attempts=0)
        directory = build("admin", "directory_v1", http=with_auth, static_discovery=True, cache_discovery=False)

        def collect(email, user, error):
            if error:
                return
            # Never override an explicit suspension or conflicting directory identity.
            excluded.add(email)
            if not isinstance(user, dict) or user.get("suspended") or user.get("archived"):
                return
            primary = user.get("primaryEmail")
            aliases = user.get("aliases", [])
            extra_aliases = user.get("nonEditableAliases", [])
            if not is_internal_email(primary) or not isinstance(aliases, list) or not isinstance(extra_aliases, list):
                return
            if email not in {address.lower() for address in [primary, *aliases, *extra_aliases] if is_internal_email(address)}:
                return
            excluded.discard(email)
            name_fields = user.get("name")
            if not isinstance(name_fields, dict):
                return
            for name in (name_fields.get("displayName"), name_fields.get("fullName")):
                if isinstance(name, str) and _valid_display_field(name.strip(), 80):
                    matches[email] = name.strip()
                    break

        batch = directory.new_batch_http_request(callback=collect)
        for email in missing:
            batch.add(directory.users().get(userKey=email,
                fields="primaryEmail,aliases,nonEditableAliases,name(displayName,fullName),suspended,archived"), request_id=email)
        batch.execute()
    except Exception as exc:
        logging.getLogger(__name__).warning("Directory name lookup unavailable (%s, HTTP %s)", *cloud_error_status(exc))
    unmatched = [email for email in missing if email not in matches and email not in excluded]
    matches.update(_workspace_attendee_names(unmatched, [*(attendee_names or {}).values(), *matches.values()]))
    return matches


def enroll_organization(store, calendar_factory=None, now=None, budget_seconds=20):
    """Connect calendars for colleagues without settings, with per-meeting approval.

    Colleagues come from the company directory (when that permission is granted),
    MEETING_ORG_ENROLL_EMAILS, and company addresses invited to meetings already
    on enrolled calendars. Someone who switched the bot off keeps their setting.
    Notes still go only to the people invited to each meeting. Bounded in time,
    because it runs inside the per-minute calendar sync.
    """
    from reel_organization import is_internal_email
    domain = org_auto_enroll_domain()
    if not domain:
        return []
    started = time.monotonic()
    remaining = lambda: budget_seconds - (time.monotonic() - started)
    now = now or datetime.now(UTC)
    marker, marker_generation = store.load("org-enrollment/last", timeout=2)
    marker = marker or {}
    last = marker.get("at")
    if last and now - datetime.fromisoformat(last) < ORG_ENROLL_INTERVAL:
        return []
    # Addresses that weren't reachable (groups, people who left) are retried daily, not hourly.
    unreachable = {email: at for email, at in (marker.get("unreachable") or {}).items()
                   if now - datetime.fromisoformat(at) < timedelta(days=1)}
    factory = calendar_factory or GoogleCalendarFactory()
    candidates = {e.strip().lower() for e in os.getenv("MEETING_ORG_ENROLL_EMAILS", "").split(",") if e.strip()}
    admin = os.getenv("MEETING_DIRECTORY_ADMIN", "").strip().lower()
    if admin and hasattr(factory, "directory_emails"):
        candidates |= factory.directory_emails(domain, admin)
    prefix = store.prefix + "/calendar/" if store.prefix else "calendar/"
    configured, finished = set(), True
    for blob in store.bucket.list_blobs(prefix=prefix, timeout=5, retry=None):
        if remaining() <= 5:
            finished = False
            break
        key = blob.name[len(store.prefix) + 1:] if store.prefix else blob.name
        try:
            state, _ = store.load(key.removesuffix(".json"), timeout=2)
        except Exception:
            continue
        if (state or {}).get("config"):
            configured.add(key.removesuffix(".json"))
        for event in (state or {}).get("events", {}).values():
            candidates |= {str(a).lower() for a in event.get("attendees", []) if isinstance(a, str)}
    enrolled = []
    for email in sorted(e for e in candidates if is_internal_email(e)) if finished else ():
        key = "calendar/" + digest(email)
        if key in configured or email in unreachable:
            continue  # already set up, switched off by its owner, or recently unreachable
        if remaining() <= 0:
            finished = False
            break
        if not (hasattr(factory, "reachable") and factory.reachable(email)):
            unreachable[email] = now.isoformat()
            continue
        try:
            state, generation = store.load(key, timeout=2)
            state = state or {"config": None, "events": {}}
            if state.get("config"):
                continue
            uid = (state.get("identity") or {}).get("owner_uid") or org_placeholder_uid(email)
            state["config"] = {"enabled": True, "calendar_ids": ["primary"], "owner_uid": uid, "consent_mode": "ask",
                               "consent_basis": "organization", "scope_revision": uuid.uuid4().hex,
                               "enrolled_at": now.isoformat()}
            state["identity"] = {"owner_email": email, "owner_uid": uid}
            state.setdefault("events", {})
            store.cas(key, state, generation, timeout=2)
            enrolled.append(email)
        except Exception:
            continue
    # An unfinished pass resumes next minute; a finished one waits an hour.
    store.cas("org-enrollment/last", {"at": now.isoformat() if finished else (now - ORG_ENROLL_INTERVAL).isoformat(),
                                      "unreachable": unreachable}, marker_generation, timeout=2)
    return enrolled


def install_calendar_routes(app, claims_for_request, store_for_request, deliver_notes,
                            *, calendar_factory=None, scheduler=None, dispatcher_factory=None):
    raw_store_for_request = store_for_request

    def store_for_request():
        """One read cache per request, shared by every helper in that request."""
        from flask import g, has_request_context
        if not has_request_context():
            return raw_store_for_request()
        cache = getattr(g, "_calendar_read_cache", None)
        if cache is None:
            cache = g._calendar_read_cache = _RequestReadCache(raw_store_for_request())
        return cache
    def public_oauth():
        from public_calendar_oauth import PublicCalendarOAuth
        return PublicCalendarOAuth(store_for_request())

    def service():
        store = store_for_request()
        factory = calendar_factory or (
            (lambda owner, ids, uid: public_oauth().factory(owner, ids, uid))
            if public_account_access() else GoogleCalendarFactory()
        )
        return CalendarMeetings(store, factory, scheduler or CloudTasks(),
                                dispatcher_factory(store) if dispatcher_factory else BotDispatcher(store),
                                grant_reader=lambda owner, uid: public_grant_id(store, owner, uid),
                                desktop_preference=lambda owner, event, now: desktop_preference(store, owner, event, now))

    def capabilities(claims):
        owner = claims["email"].lower()
        providers = effective_cloud_providers(owner)
        result = {"calendar": bool(os.getenv("CALENDAR_TASK_QUEUE") and
                                  (calendar_factory or os.path.isfile(os.getenv("GOOGLE_CALENDAR_CREDENTIALS", "")))),
                "bot": (not cloud_requires_calendar() or bool(providers)) and bool(os.getenv("BOT_JOB_NAME") and os.getenv("BOT_BUCKET")),
                "provider": os.getenv("MEETING_CAPTURE_PROVIDER", "independent"),
                "cloud_providers": providers if os.getenv("BOT_JOB_NAME") and os.getenv("BOT_BUCKET") else [],
                "desktop_local_first": desktop_local_first_enabled(owner)}
        if public_account_access():
            from public_calendar_oauth import PublicCalendarOAuth
            result["calendar_oauth"] = bool(os.getenv("CALENDAR_TASK_QUEUE") and PublicCalendarOAuth.configured())
            result["calendar_authorized"] = result["calendar_oauth"] and public_oauth().connected(claims)
            result["calendar"] = result["calendar_authorized"]
            result["bot"] = result["bot"] and result["calendar"]
        return result

    def prefetch(keys):
        """Load many small objects at once; a missing or unreadable one is left for the caller to load again."""
        from concurrent.futures import ThreadPoolExecutor
        keys = list(dict.fromkeys(k for k in keys if k))
        if not keys:
            return {}
        store = store_for_request()
        def one(key):
            try:
                return key, store.load(key)[0]
            except Exception:
                return key, None
        with ThreadPoolExecutor(max_workers=min(16, len(keys))) as pool:
            return {key: value for key, value in pool.map(one, keys) if value is not None}

    def owner_state(claims):
        return store_for_request().load("calendar/" + digest(claims["email"].lower()))

    def calendar_claims():
        claims = claims_for_request()
        state, _ = owner_state(claims)
        CalendarMeetings._verify_binding(state or {}, claims)
        return claims

    def public_events(claims, settings, history_before=None):
        state, _ = owner_state(claims)
        state = state or {}
        config = state.get("config") or {}
        selected = set(config.get("calendar_ids", [])) if settings and settings.get("enabled") else set()
        events = (event for event in state.get("events", {}).values() if event.get("attempted")
                  or event.get("execution_id") or event.get("status") == "completed"
                  or (not event.get("calendar_excluded") and event.get("calendar_id") in selected))
        next_history_before = None
        if public_account_access():
            def order(event):
                return event.get("start", ""), event["id"]

            visible = sorted(events, key=order)
            now = datetime.now(UTC).isoformat()
            def current(event):
                return event.get("end", "").replace("Z", "+00:00") >= now

            upcoming = [e for e in visible if current(e)]
            history = [e for e in reversed(visible) if e.get("execution_id") and not current(e)]
            if history_before is not None:
                cursor = state.get("events", {}).get(history_before)
                if not cursor or not cursor.get("execution_id"):
                    raise CalendarMeetingError("Invalid recording history cursor")
                history = [e for e in history if order(e) < order(cursor)]
                upcoming = []
            if len(history) > 25:
                next_history_before = history[24]["id"]
            visible = upcoming[:50] + history[:25]
        else:
            visible = sorted(events, key=lambda e: e.get("start", ""))[-100:]
        # Each event's record lives in its own object. Read them together, not one after another.
        records = prefetch(["executions/" + e["execution_id"] for e in visible if e.get("execution_id")]
                           + [e["shared_claim"] for e in visible if not e.get("execution_id") and e.get("shared_claim")])
        claims_found = [records.get(e["shared_claim"]) for e in visible if not e.get("execution_id") and e.get("shared_claim")]
        records.update(prefetch(["executions/" + c["execution_id"] for c in claims_found if c and c.get("execution_id")]))
        preferences = prefetch([video_preference_key(e) for e in visible if e.get("status") == "scheduled"
                                and video_approved(claims["email"], config, {**e, "video_disabled": False})])
        load = lambda key: (records[key], 0) if key in records else store_for_request().load(key)
        result = []
        for event in visible:
            public = CalendarMeetings._public(event, claims["email"].lower())
            record = None
            if event.get("launch_uncertain"):
                public["detail"] = "Entry request outcome is unconfirmed; a duplicate request is blocked."
            if event.get("execution_id"):
                record, _ = load("executions/" + event["execution_id"])
                if record and not same_account(record.get("owner_id"), claims):
                    record = None
                if record:
                    if record.get("gce_team") is True and record.get("status") == "requesting_entry":
                        public["detail"] = CLOUD_QUEUE_PENDING_DETAIL
                    if record.get("stop_reason"):
                        public["stop_reason"] = record["stop_reason"]
                    public["notion_status"] = record.get("notion_status", "pending")
                    public["notion_url"] = "" if public_account_access() else record.get("notion_url", "")
                    if record.get("attendee_copy"):
                        public["attendee_copy"] = record["attendee_copy"]
                    public["audio_available"] = bool(record.get("artifacts", {}).get("system-audio.wav")
                                                     and record.get("audio_generation"))
                    note_id = delivery_note_id(event, record)
                    if note_id and not public_account_access():
                        public["note_id"] = note_id
                    public["video_available"] = bool(record.get("artifacts", {}).get("recording.mp4"))
                    if (record.get("capture_video") is True and record.get("status") == "completed"
                            and public["audio_available"] and not public["video_available"]):
                        public["video_missing"] = True
                    public["transcript_available"] = bool(record.get("artifacts", {}).get("transcript.txt"))
                    if public_account_access():
                        public["summary_available"] = bool(record.get("artifacts", {}).get("summary.json"))
                    if record.get("status") == "failed" and record.get("failure_category") in CLOUD_FAILURE_CODES:
                        public["status"] = "failed"
                        public["failure_category"] = record["failure_category"]
                        public["local_fallback_allowed"] = permits_local_fallback(record)
                        if record.get("failed_at"):
                            public["failed_at"] = record["failed_at"]
                    if record.get("status") == "failed":
                        public["status"] = "failed"
                        if record.get("failure_code") == CLOUD_QUEUE_EXPIRED:
                            public["detail"] = CLOUD_QUEUE_EXPIRED_DETAIL
                        if record.get("recover_partial") is True:
                            public["recovery_status"] = record.get("processing_status", "processing")
                            public["recovery_summary_available"] = bool(record.get("artifacts", {}).get("summary.json"))
                        elif has_recovery_media(record):
                            public["recovery_available"] = True
                    if record.get("processing_status") == "review_required":
                        public["detail"] = "Review the transcript; notes were not delivered."
                    elif record.get("processing_status") == "transcript_too_long":
                        public["detail"] = "Transcript exceeds the summary limit; download the full transcript."
                    elif record.get("processing_status") == "calendar_selection_required":
                        public["detail"] = "Select the meeting calendar and retry to send notes. The recording and transcript are available."
            elif event.get("shared_claim") and not public_account_access():
                claim, _ = load(event["shared_claim"])
                record, _ = load("executions/" + claim["execution_id"]) if claim else (None, 0)
                if record:
                    public["status"] = record.get("status", public["status"])
                    public["notion_status"] = record.get("notion_status", "pending")
                    if record.get("status") == "failed" and record.get("failed_at"):
                        public["failed_at"] = record["failed_at"]
                if claim and claim.get("event_id") and (not record or record.get("status") == "requesting_entry"):
                    # Pre-launch errors can leave the execution absent or pending.
                    # Only a known leader failure changes the shared projection;
                    # missing receipts and uncertain Cloud Run responses stay pending.
                    leader_state, _ = store_for_request().load("calendar/" + claim["owner_hash"])
                    leader_event = (leader_state or {}).get("events", {}).get(claim["event_id"], {})
                    if leader_event.get("status") == "failed":
                        public["status"] = "failed"
                public["detail"] = {
                    "recording": f"Meeting is being recorded for this invitation. Notes appear in {notes_location()}.",
                    "joined": "Meeting capture has joined this invitation.",
                    "awaiting_admission": "Meeting capture is awaiting admission for this invitation.",
                    "failed": "Meeting capture could not be completed for this invitation.",
                }.get(public["status"], "Meeting capture is pending for this invitation.")
                if record:
                    if record.get("failure_code") == CLOUD_QUEUE_EXPIRED:
                        public["detail"] = CLOUD_QUEUE_EXPIRED_DETAIL
                    elif record.get("gce_team") is True and public["status"] == "requesting_entry":
                        public["detail"] = CLOUD_QUEUE_PENDING_DETAIL
                if public["status"] == "completed":
                    public["detail"] = {
                        "no_speech": "No meeting speech was captured for this invitation.",
                        "review_required": "Meeting notes for this invitation require review.",
                        "transcript_too_long": "Meeting transcript for this invitation exceeds the summary limit.",
                        "calendar_selection_required": "Meeting notes are waiting for calendar access.",
                        "delivered": f"Meeting notes for this invitation are available in {notes_location()}.",
                    }.get((record or {}).get("processing_status"),
                          "Meeting capture is complete for this invitation. Notes are being prepared.")
            if public.get("status") == "scheduled" and video_approved(claims["email"], config, {**event, "video_disabled": False}):
                public["can_choose_video"] = True
                shared = preferences.get(video_preference_key(event)) or {}
                public["capture_video"] = not event.get("video_disabled") and not shared.get("audio_only")
            if record and record.get("capture_video"):
                public["capture_video"] = True
            capture_health(public, record, datetime.now(UTC))
            if public.get("capture_stale"):
                public["detail"] = "No recorder update for 90 seconds. Check whether recording is still active."
            elif public.get("audio_warning"):
                public["detail"] = "No sound detected for at least 90 seconds. Check the meeting audio."
            elif record and record.get("processing_status") == "no_speech":
                public["detail"] = "No meeting speech was captured for this invitation."
            elif public.get("stop_reason") in {"source_lost", "capture_failed", "permission_revoked"}:
                public["detail"] = "Recording interrupted. Only part of the meeting may have been saved."
            result.append(public)
        return result, next_history_before

    def event_execution(claims, event_id):
        state, _ = owner_state(claims)
        event = (state or {}).get("events", {}).get(event_id)
        if not event or not event.get("execution_id"):
            raise CalendarMeetingError("No capture is available for this meeting")
        record, _ = store_for_request().load("executions/" + event["execution_id"])
        if not record or not same_account(record.get("owner_id"), claims):
            raise CalendarMeetingError("Meeting capture is unavailable")
        if public_account_access():
            expected_prefix = "reel-meetings/bot/" + digest(claims["sub"]) + "/" + event["execution_id"] + "/"
            if (record.get("event_id") != event_id or record.get("output_bucket") != os.getenv("BOT_BUCKET")
                    or record.get("output_prefix") != expected_prefix):
                raise CalendarMeetingError("Meeting capture is unavailable")
        return record

    from meeting_playback import install_playback_routes
    install_playback_routes(app, calendar_claims, store_for_request, owner_state, event_execution,
                            delivery_note_id, video_approved, save_video_preference,
                            lambda: request.headers.get("Origin", "") in trusted_origins())

    def payload():
        value = request.get_json(silent=True)
        if not isinstance(value, dict):
            raise CalendarMeetingError("JSON object required")
        return value

    def internal_identity():
        from google.auth.transport.requests import Request
        from google.oauth2 import id_token
        auth = request.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return False
        try:
            claims = id_token.verify_oauth2_token(auth[7:], Request(), audience=os.environ["MEETING_SERVICE_URL"])
            return claims.get("email") == os.environ["INTERNAL_SERVICE_ACCOUNT"] and claims.get("email_verified") is True
        except Exception:
            return False

    def stored_claims(owner_hash):
        if not isinstance(owner_hash, str) or len(owner_hash) != 64 or any(x not in "0123456789abcdef" for x in owner_hash):
            raise CalendarMeetingError("Invalid owner")
        state, _ = store_for_request().load("calendar/" + owner_hash)
        identity = (state or {}).get("identity") or (state or {}).get("config") or {}
        email, uid = identity.get("owner_email"), identity.get("owner_uid")
        if not email or not uid or digest(email) != owner_hash:
            raise CalendarMeetingError("Unknown calendar owner")
        claims = {"sub": uid, "email": email, "email_verified": True}
        CalendarMeetings._verify_binding(state or {}, claims)
        return claims

    @app.errorhandler(CalendarMeetingError)
    def calendar_error(exc):
        if isinstance(exc, DesktopClaimConflict):
            return jsonify(error=str(exc), retryable=exc.retryable), exc.status
        return jsonify(error=str(exc)), exc.status

    @app.after_request
    def private_calendar_response(response):
        if request.path.startswith(("/calendar", "/internal")):
            response.headers["Cache-Control"] = "no-store"
        if request.path.startswith("/calendar/oauth/"):
            response.headers["Referrer-Policy"] = "no-referrer"
        return response

    @app.route("/calendar/oauth/start", methods=["POST", "OPTIONS"])
    def start_calendar_oauth():
        if not public_account_access():
            return jsonify(error="Calendar authorization is unavailable"), 404
        if request.method == "OPTIONS":
            return "", 204
        origin = request.headers.get("Origin", "")
        if not origin.startswith("https://") or origin not in trusted_origins():
            return jsonify(error="Origin not allowed"), 403
        claims = calendar_claims()
        return jsonify(authorization_url=public_oauth().begin(claims, origin))

    @app.post("/calendar/oauth/callback")
    def complete_calendar_oauth():
        if not public_account_access():
            return jsonify(error="Calendar authorization is unavailable"), 404
        fields = ("state", "code", "error", "iss")
        if any(len(request.form.getlist(field)) > 1 for field in fields):
            raise CalendarMeetingError("Invalid Calendar authorization response")
        if request.form.get("iss", "https://accounts.google.com") != "https://accounts.google.com":
            raise CalendarMeetingError("Invalid Calendar authorization response")
        origin, success = public_oauth().complete(request.form.get("state"), request.form.get("code"), request.form.get("error"))
        if not origin.startswith("https://") or origin not in trusted_origins():
            raise CalendarMeetingError("Invalid Calendar authorization response")
        return redirect(origin + "/notetaker?calendar_oauth=" + ("connected" if success else "error"), code=303)

    @app.route("/calendar/settings", methods=["GET", "POST", "OPTIONS"])
    @app.route("/calendar/sources", methods=["GET", "OPTIONS"])
    @app.route("/calendar/connect", methods=["POST", "OPTIONS"])
    @app.route("/calendar/disconnect", methods=["POST", "OPTIONS"])
    @app.route("/calendar/sync", methods=["POST", "OPTIONS"])
    @app.route("/calendar/meetings", methods=["GET", "OPTIONS"])
    def calendar_settings():
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        core = service()
        if request.path.endswith("/sources"):
            if not capabilities(claims)["calendar"]:
                return jsonify(error="Google Calendar is not configured"), 503
            return jsonify(sources=core.sources(claims))
        sync_error = None
        if request.method == "POST":
            data = payload()
            if request.path.endswith("/disconnect"):
                core.disconnect(claims)
                if public_account_access():
                    from public_calendar_oauth import PublicCalendarOAuth
                    if PublicCalendarOAuth.configured():
                        public_oauth().disconnect(claims)
            elif request.path.endswith("/connect"):
                if not capabilities(claims)["calendar"]:
                    return jsonify(error="Calendar scheduling is not configured"), 503
                ids = data.get("calendar_ids")
                if not isinstance(ids, list) or not 1 <= len(ids) <= 25 or any(not isinstance(item, str) for item in ids):
                    raise CalendarMeetingError("Explicitly select one or more Google calendars")
                grant_id = (public_grant_id(store_for_request(), claims["email"].lower(), claims["sub"])
                            if public_account_access() else None)
                available = {source["id"] for source in core.sources(claims)}
                if any(item not in available for item in ids):
                    raise CalendarMeetingError("Select calendars available to your Google account")
                core.connect(claims, ids, grant_id=grant_id)
                try:
                    core.sync(claims)
                except CalendarProviderError:
                    sync_error = "Calendar choices saved. Sync calendar to retry loading meetings."
            elif request.path.endswith("sync"):
                core.sync(claims)
            else:
                core.set_consent_mode(claims, data.get("consent_mode"), data.get("participant_consent_attested") is True,
                                      data.get("scope_revision"))
        settings = core.settings(claims)
        if request.path.endswith("/meetings"):
            events, cursor = public_events(claims, settings, request.args.get("history_before"))
            return jsonify(meetings=events, next_history_before=cursor) if public_account_access() else jsonify(meetings=events, consent_mode=settings.get("consent_mode", "ask"))
        events, cursor = public_events(claims, settings)
        result = {"config": settings, "events": events, "capabilities": capabilities(claims)}
        if public_account_access():
            result["next_history_before"] = cursor
        if sync_error:
            result["sync_error"] = sync_error
        return jsonify(result)

    @app.route("/calendar/meetings/<event_id>/join", methods=["GET", "OPTIONS"])
    def calendar_join_link(event_id):
        """Hand the owner their own meeting link, one meeting at a time, only when they ask to join."""
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        if not re.fullmatch(r"[0-9a-f]{64}", event_id):
            return jsonify(error="Not found"), 404
        state, _ = owner_state(claims)
        event = ((state or {}).get("events") or {}).get(event_id)
        url = event.get("join_url") if isinstance(event, dict) else None
        if (not url or event.get("status") in ("cancelled", "completed", "failed")
                or _parse_join_end(event) < datetime.now(UTC)):
            return jsonify(error="This meeting has no link to join"), 404
        return jsonify(url=url)

    def desktop_takeover_allowed(config, event, *, local_first=False):
        automatic = config.get("consent_mode") == "approved" and not event.get("manual_desktop")
        return (automatic == local_first and not event.get("attempted")
                and not event.get("execution_id") and not event.get("calendar_excluded")
                and event.get("status") in {"scheduled", "awaiting_consent"})

    @app.route("/calendar/desktop/ready", methods=["POST", "OPTIONS"])
    def desktop_ready():
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        owner = claims["email"].lower()
        data = payload()
        if (set(data) not in ({"recording_enabled_by_user"}, {"recording_enabled_by_user", "scope_revision"})
                or data.get("recording_enabled_by_user") is not True or not desktop_local_first_enabled(owner)):
            return jsonify(ready=False)
        state, _ = owner_state(claims)
        config = (state or {}).get("config") or {}
        scope_revision = config.get("scope_revision", "legacy")
        if (not config.get("enabled") or config.get("consent_mode") != "approved"
                or ("scope_revision" in data and data["scope_revision"] != scope_revision)
                or not service().grant_active(owner, config)):
            return jsonify(ready=False)
        store = store_for_request()
        now = datetime.now(UTC)
        earliest = now - timedelta(seconds=LOCAL_FIRST_GRACE_SECONDS)
        latest = now + timedelta(seconds=DISPATCH_LEAD_SECONDS + DESKTOP_READY_SECONDS)
        candidates = sorted((state.get("events") or {}).values(), key=lambda event: event["start"])
        count = 0
        for event in candidates:
            start = datetime.fromisoformat(event["start"].replace("Z", "+00:00"))
            if start > latest:
                break
            if (start < earliest or _parse_join_end(event) <= now
                    or not automatic_entry_allowed(event)
                    or event.get("calendar_id") not in config.get("calendar_ids", [])
                    or not desktop_takeover_allowed(config, event, local_first=True)
                    or not cloud_capture_enabled(owner, event.get("join_url"))):
                continue
            mark_desktop_ready(store, owner, event, now)
            count += 1
            if count == 10:
                break
        return jsonify(ready=True, scope_revision=scope_revision)

    @app.route("/calendar/desktop", methods=["GET", "OPTIONS"])
    def desktop_calendar():
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        state, _ = owner_state(claims)
        config = (state or {}).get("config") or {}
        owner = claims["email"].lower()
        selected = config.get("calendar_ids", []) if (config.get("enabled") and
            service().grant_active(owner, config)) else []
        bot_first = request.args.get("bot_first") == "1"
        local_first_approved = bool(not bot_first and selected and config.get("consent_mode") == "approved"
                                    and desktop_local_first_enabled(owner))
        local_entry = request.args.get("local_entry") == "1"
        local_first = local_entry and request.args.get("local_first") == "1" and local_first_approved
        events, cloud_events = [], []
        now = datetime.now(UTC)
        visible = [event for event in (state or {}).get("events", {}).values()
                   if event.get("status") != "cancelled" and event.get("join_url")
                   and (automatic_entry_allowed(event) or (bot_first and cloud_entry_allowed(event, owner, config)))]
        active_keys = {event["id"]: desktop_entry_key(owner, event) for event in visible
                       if (local_first or event.get("manual_desktop")) and cloud_capture_enabled(owner, event["join_url"])
                       and datetime.fromisoformat(event["start"].replace("Z", "+00:00")) <= now + timedelta(seconds=DISPATCH_LEAD_SECONDS + 30)
                       and _parse_join_end(event) + timedelta(minutes=5) > now}
        active_claims = prefetch(active_keys.values())
        # Only the owning account receives a reason for a cloud failure. Keep shared followers generic.
        active = [e for e in visible if e.get("attempted") and e.get("calendar_id") in selected
                  and _parse_join_end(e) > now]
        shared = prefetch(e["shared_claim"] for e in active if not public_account_access()
                          and not e.get("execution_id") and e.get("shared_claim"))
        def execution_for(e):
            return e.get("execution_id") or (shared.get(e.get("shared_claim")) or {}).get("execution_id")
        live_records = prefetch("executions/" + execution_for(e) for e in active if execution_for(e))
        for event in visible:
            end = _parse_join_end(event)
            item = CalendarMeetings._public(event, owner)
            record = live_records.get("executions/" + (execution_for(event) or ""))
            owns_record = bool(record and event.get("execution_id") and same_account(record.get("owner_id"), claims)
                               and record.get("event_id") == event["id"])
            if record and (owns_record or (event.get("shared_claim") and not event.get("execution_id"))):
                if record.get("status") in {"awaiting_admission", "joined", "recording", "completed", "failed"}:
                    item["status"] = record["status"]
                capture_health(item, record, now)
                if record.get("status") == "failed":
                    if record.get("failed_at"):
                        item["failed_at"] = record["failed_at"]
                    if owns_record and record.get("failure_category") in CLOUD_FAILURE_CODES:
                        item["failure_category"] = record["failure_category"]
                        item["local_fallback_allowed"] = permits_local_fallback(record)
            # Calendar settings stop new joins, but cannot revoke an accepted
            # or uncertain attempt. Preserve its ownership through the worker's
            # bounded end + five-minute deadline, including retained failed URLs.
            owns_cloud = (item["capture_provider"] == "cloud" and event.get("attempted")
                         and event.get("status") in {"dispatching", "requesting_entry", "awaiting_admission", "joined", "recording", "failed"}
                         and end + timedelta(minutes=5) > now)
            lease = active_claims.get(active_keys.get(event["id"])) or {}
            claim_deadline = lease.get("capture_deadline")
            if claim_deadline and datetime.fromisoformat(claim_deadline) > now:
                owns_cloud = True
                item["capture_provider"] = "cloud"
            blocked = lease.get("status") in {"denied", "begun"} and event.get("capture_source") != "desktop"
            if blocked:
                item.update(capture_provider="cloud", entry_blocked=True)
            if not owns_cloud and (not config.get("enabled")
                    or event.get("calendar_id") not in selected or end <= now):
                continue
            if owns_cloud:
                # The desktop routing consumer expires ownership using this
                # projection. Keep the authoritative occurrence end unchanged.
                item["occurrence_end"] = item["end"]
                item["end"] = (end + timedelta(minutes=5)).isoformat()
            item["cloud_owns_entry"] = owns_cloud
            # Older clients still treat configured providers as cloud-owned.
            if local_entry and item["capture_provider"] == "cloud" and not owns_cloud and not blocked:
                if (not bot_first or event.get("manual_desktop")) and desktop_takeover_allowed(config, event):
                    item.update(capture_provider="desktop", desktop_entry_required=True)
                elif local_first and desktop_takeover_allowed(config, event, local_first=True):
                    item.update(capture_provider="desktop", desktop_entry_required=True, desktop_local_first=True)
            elif event.get("desktop_entry_claimed"):
                if local_entry:
                    item["desktop_entry_required"] = True
                else:
                    # Older clients cannot coordinate this occurrence.
                    item["capture_provider"] = "cloud"
            item["join_url"] = event["join_url"]
            (cloud_events if item["capture_provider"] == "cloud" else events).append(item)
        result = {"calendar_ids": selected, "events": events, "cloud_events": cloud_events,
                  "cloud_providers": capabilities(claims)["cloud_providers"], "local_first_approved": local_first_approved,
                  "scope_revision": config.get("scope_revision", "legacy") if selected else None}
        if bot_first:
            result["consent_mode"] = config.get("consent_mode", "ask")
        if organization_desktop(claims["email"]):
            result["desktop_claims"] = desktop_claims_enabled(claims["email"])
        return jsonify(result)

    @app.route("/calendar/desktop/<event_id>/entry", methods=["POST", "OPTIONS"])
    @app.route("/calendar/desktop/<event_id>/claim", methods=["POST", "OPTIONS"])
    def desktop_calendar_claim(event_id):
        if request.method == "OPTIONS":
            return "", 204
        claims = claims_for_request()
        owner = claims["email"].lower()
        hybrid_entry = request.path.endswith("/entry")
        if not hybrid_entry and not desktop_claims_enabled(owner):
            return jsonify(error="Desktop recording reservations are unavailable"), 404
        data = payload()
        action, claim_id = data.get("action"), data.get("claim_id")
        local_first = hybrid_entry and data.get("local_first") is True
        if (set(data) not in ({"action", "claim_id", "participant_consent_attested"},
                              {"action", "claim_id", "recording_enabled_by_user"},
                              {"action", "claim_id", "recording_enabled_by_user", "local_first"})
                or ("local_first" in data and not local_first)
                or action not in ("reserve", "begin", "release", "deny")
                or (action == "deny" and not local_first)
                or not (data.get("recording_enabled_by_user") is True or data.get("participant_consent_attested") is True)):
            raise CalendarMeetingError("Invalid desktop recording action or missing recording authorization")
        try:
            if not isinstance(claim_id, str) or len(claim_id) != 36 or str(uuid.UUID(claim_id)) != claim_id:
                raise ValueError
        except ValueError:
            raise CalendarMeetingError("Invalid desktop recording reservation") from None

        def selected_occurrence(*, fresh=False):
            if fresh:
                state, _ = raw_store_for_request().load("calendar/" + digest(owner))
            else:
                state, _ = owner_state(claims)
            state = state or {}
            CalendarMeetings._verify_binding(state, claims)
            config = state.get("config") or {}
            event = state.get("events", {}).get(event_id) or {}
            if hybrid_entry:
                if not event.get("join_url"):
                    raise DesktopClaimConflict("Calendar occurrence unavailable")
                return event, config
            if not all(event.get(field) for field in ("ical_uid", "organizer_email", "desktop_occurrence_start")):
                raise DesktopClaimConflict("A verified calendar occurrence is required for automatic recording")
            if owner != event["organizer_email"] and owner not in {email.lower() for email in event["attendees"]}:
                raise DesktopClaimConflict("This account is not on the meeting invitation")
            return event, config

        event, config = selected_occurrence()
        now = datetime.now(UTC)
        store = store_for_request()
        if action in {"release", "deny"}:
            if event.get("capture_source") == "desktop" and event.get("status") in {"joined", "recording", "completed"}:
                raise DesktopClaimConflict("This meeting has already started recording")
        else:
            def verify_available(event, config):
                if not automatic_entry_allowed(event):
                    raise DesktopClaimConflict("Declined calendar invitations require explicit manual entry")
                if hybrid_entry and (not cloud_capture_enabled(owner, event.get("join_url"))
                        or (local_first and not desktop_local_first_enabled(owner))
                        or not desktop_takeover_allowed(config, event, local_first=local_first)):
                    raise DesktopClaimConflict("This meeting is unavailable for local entry")
                now = datetime.now(UTC)
                start = datetime.fromisoformat(event["start"].replace("Z", "+00:00"))
                if (config.get("enabled") is not True or event.get("calendar_id") not in config.get("calendar_ids", [])
                        or not canonical_join_url(event.get("join_url")) or event.get("execution_id")
                        or (event.get("attempted") and event.get("capture_source") != "desktop")
                        or event.get("status") in {"cancelled", "completed"}
                        or start > now + timedelta(seconds=30)
                        or (local_first and action == "reserve" and now >= start + timedelta(seconds=LOCAL_FIRST_GRACE_SECONDS))
                        or datetime.fromisoformat(event["end"].replace("Z", "+00:00")) <= now):
                    raise DesktopClaimConflict("This meeting is unavailable for desktop recording")

            verify_available(event, config)
            current = service()._event_current(owner, config, event, now, verify_desktop_occurrence=not hybrid_entry)
            if current is None:
                raise CalendarProviderError("Could not verify the meeting on its selected calendar")
            latest, selection = selected_occurrence(fresh=True)
            verify_available(latest, selection)
            if (not current or not automatic_entry_allowed(latest)
                    or selection.get("scope_revision") != config.get("scope_revision")
                    or any(latest.get(k) != event.get(k) for k in
                           ("join_url", "ical_uid", "organizer_email", "desktop_occurrence_start"))):
                raise CalendarSelectionChanged("Calendar occurrence changed before recording")
            event = latest
            cloud_key = shared_cloud_capture_key(event)
            if cloud_key and not hybrid_entry:
                cloud_claim, _ = store.load(cloud_key, timeout=2)
                deadline = (cloud_claim or {}).get("capture_deadline")
                if deadline and datetime.fromisoformat(deadline) > datetime.now(UTC):
                    raise DesktopClaimConflict("This meeting is still assigned to a cloud recorder")

        binding = {"owner": digest(claims["sub"]), "event_id": event_id, "claim_id": claim_id}
        end = datetime.fromisoformat(event["end"].replace("Z", "+00:00"))
        def record_room_claim(result):
            if action not in {"begin", "release"}:
                return result
            core = service()
            def record(state):
                core._verify_binding(state, claims)
                current = state.get("events", {}).get(event_id)
                if action == "release":
                    if not current or current.get("desktop_room_claim") != claim_id:
                        return False, result
                    current.pop("desktop_room_claim")
                    return True, result
                if (not current or current.get("continuation_claim")
                        or current.get("status") in {"completed", "failed", "cancelled", "declined"}
                        or gce_event_fingerprint(current) != gce_event_fingerprint(event)
                        or any(other.get("continuation_claim") for other in core.overlapping_room_events(state, current))):
                    raise DesktopClaimConflict("This room is unavailable for another recording")
                if current.get("desktop_room_claim") == claim_id:
                    return False, result
                current["desktop_room_claim"] = claim_id
                return True, result
            try:
                return core._mutate(owner, record)
            except DesktopClaimConflict:
                if action == "begin":
                    if hybrid_entry:
                        update_hybrid_claim(store, owner, event, binding, "release", end)
                    else:
                        update_desktop_claim(store, key, binding, "release", end)
                raise

        if hybrid_entry:
            # Missing scope in historical ask-mode leases is equivalent to None.
            binding["scope_revision"] = config.get("scope_revision", "legacy") if local_first else None
            if local_first:
                if action in {"release", "deny"}:
                    current, _ = store.load("desktopowner/" + owner_occurrence(owner, event), timeout=2)
                    if current and all(current.get(k) == binding[k] for k in ("owner", "event_id", "claim_id")):
                        binding["scope_revision"] = current.get("scope_revision")
            result = update_hybrid_claim(store, owner, event, binding, action, end)
            if (local_first and action == "release" and config.get("enabled")
                    and config.get("consent_mode") == "approved" and event.get("calendar_id") in config.get("calendar_ids", [])):
                start = datetime.fromisoformat(event["start"].replace("Z", "+00:00"))
                # The existing fallback remains safe even if this acceleration fails.
                retry_at = max(start + timedelta(seconds=LOCAL_FIRST_GRACE_SECONDS),
                               now.replace(microsecond=0) + timedelta(seconds=1))
                if retry_at < end:
                    try:
                        service().task_scheduler.schedule(digest(owner), event["id"], event["occurrence_start"],
                            event.get("task_generation"), desktop_retry_at=retry_at)
                    except Exception:
                        app.logger.warning("Could not accelerate cloud fallback after a Mac released a meeting")
            return jsonify(status=record_room_claim(result))
        key = "desktopcapture/" + digest(json.dumps([organization_domain(), event["ical_uid"],
            event["organizer_email"], event["desktop_occurrence_start"]], separators=(",", ":")))
        return jsonify(status=record_room_claim(update_desktop_claim(store, key, binding, action, end)))

    @app.route("/calendar/desktop/<event_id>/continue", methods=["POST", "OPTIONS"])
    def desktop_continuation(event_id):
        """Reserve a user-requested local segment without reopening a bot dispatch or rewriting its result."""
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        owner = claims["email"].lower()
        body = payload()
        action, attempt, reason = body.get("action"), body.get("claim_id"), body.get("stop_reason")
        if (action not in ("begin", "release") or body.get("participant_consent_attested") is not True
                or not isinstance(attempt, str) or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", attempt)
                or (reason is not None and (action != "release" or not isinstance(reason, str) or reason not in DESKTOP_STOP_REASONS))):
            raise CalendarMeetingError("Invalid local recording request")
        core = service()
        initial, _ = owner_state(claims)
        config = initial.get("config") or {}
        event = initial.get("events", {}).get(event_id)
        if not event:
            raise DesktopClaimConflict("Meeting unavailable")
        now = datetime.now(UTC)
        if action == "begin":
            eligible = event.get("status") == "completed" and event.get("capture_source") == "desktop" and not event.get("execution_id")
            if event.get("execution_id") and event.get("status") == "failed":
                record, _ = store_for_request().load("executions/" + event["execution_id"])
                eligible = bool(record and same_account(record.get("owner_id"), claims) and record.get("event_id") == event_id
                                and permits_local_fallback(record))
            if (not eligible or event.get("calendar_excluded") or not event.get("attempted")
                    or not (datetime.fromisoformat(event["start"].replace("Z", "+00:00")) <= now < _parse_join_end(event))
                    or not core._event_current(owner, config, event, now)):
                raise DesktopClaimConflict("This meeting is unavailable for local continuation")

        def mutate(state):
            core._verify_binding(state, claims)
            current = state.get("events", {}).get(event_id)
            if not current:
                raise DesktopClaimConflict("Meeting unavailable")
            active = current.get("continuation_claim")
            finished = current.get("continuation_finished", [])
            if action == "release":
                if attempt in finished:
                    return False, {"status": "released"}
                if active != attempt:
                    # A lost begin response can cause release to arrive first. Retire
                    # that ID without changing another capture or its public receipt.
                    if len(finished) >= 128:
                        raise DesktopClaimConflict("This recording request is unavailable")
                    current["continuation_finished"] = [*finished, attempt]
                    return True, {"status": "released"}
                current.pop("continuation_claim")
                current["continuation_finished"] = [*finished, attempt]
                current["continuation_stop_reason"] = reason or "unknown"
                return True, {"status": "released"}
            latest = state.get("config") or {}
            if (not latest.get("enabled") or latest.get("scope_revision") != config.get("scope_revision")
                    or current.get("calendar_id") not in latest.get("calendar_ids", []) or current.get("calendar_excluded")
                    or gce_event_fingerprint(current) != gce_event_fingerprint(event) or current.get("status") != event.get("status")
                    or current.get("execution_id") != event.get("execution_id") or _parse_join_end(current) <= datetime.now(UTC)):
                raise DesktopClaimConflict("Meeting changed before local capture")
            if active == attempt:
                return False, {"status": "begun"}
            if active or attempt in finished or len(finished) >= 128:
                raise DesktopClaimConflict("This recording request is unavailable")
            if any(other.get("continuation_claim") or other.get("desktop_room_claim")
                   or other.get("status") in {"dispatching", "requesting_entry", "awaiting_admission", "joined", "recording"}
                   for other in core.overlapping_room_events(state, current)):
                raise DesktopClaimConflict("Another recording is handling this room")
            current["continuation_claim"] = attempt
            current.pop("continuation_stop_reason", None)
            return True, {"status": "begun"}

        return jsonify(core._mutate(owner, mutate))

    @app.route("/calendar/desktop/<event_id>/state", methods=["POST", "OPTIONS"])
    def desktop_calendar_state(event_id):
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        data = payload()
        status = data.get("state")
        if not (data.get("recording_enabled_by_user") is True or data.get("participant_consent_attested") is True):
            raise CalendarMeetingError("Desktop recording must be enabled")
        if status not in {"requesting_entry", "awaiting_admission", "joined", "recording", "completed", "failed"}:
            raise CalendarMeetingError("Unsupported desktop state")
        core = service()
        owner = claims["email"].lower()
        reason = data.get("stop_reason")
        if reason is not None and (status not in {"completed", "failed"} or not isinstance(reason, str) or reason not in DESKTOP_STOP_REASONS):
            raise CalendarMeetingError("Invalid stop reason")
        entry_id = data.get("entry_id")
        if entry_id is not None and (not isinstance(entry_id, str)
                or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", entry_id)):
            raise CalendarMeetingError("Invalid desktop entry")
        def update(state):
            event = state.get("events", {}).get(event_id)
            config = state.get("config") or {}
            core._verify_binding(state, claims)
            finishing_desktop = (event and status in {"completed", "failed"}
                                 and event.get("capture_source") == "desktop"
                                 and event.get("status") in {"recording", status})
            if (not event or not config.get("enabled")
                    or event.get("calendar_id") not in config.get("calendar_ids", [])
                    or event.get("status") == "cancelled" or event.get("execution_id")
                    or event.get("calendar_excluded") or not core.grant_active(owner, config)
                    or (event.get("attempted") and event.get("capture_source") != "desktop")
                    or (not finishing_desktop and datetime.fromisoformat(event["end"].replace("Z", "+00:00")) <= datetime.now(UTC))):
                raise CalendarMeetingError("Calendar occurrence is unavailable for desktop capture")
            if entry_id or event.get("desktop_entry_claimed") or cloud_capture_enabled(owner, event.get("join_url")):
                if not entry_id:
                    raise CalendarMeetingError("This occurrence requires a desktop reservation")
                binding, _ = store_for_request().load("desktopowner/" + owner_occurrence(owner, event))
                if (not binding or binding.get("claim_id") != entry_id or binding.get("event_id") != event_id
                        or binding.get("owner") != digest(claims["sub"]) or binding.get("status") != "begun"):
                    raise DesktopClaimConflict("This occurrence has no active recording from this Mac")
                event["desktop_entry_claimed"] = True
            if event.get("capture_source") == "desktop" and event.get("status") in {"completed", "failed"}:
                if status != event["status"]:
                    raise DesktopClaimConflict("The original desktop recording has ended")
                if event.get("stop_reason", "unknown") != "unknown" or not reason:
                    return False, {"id": event_id, "status": status}
            if status not in {"completed", "failed"} and any(other.get("continuation_claim")
                    for other in core.overlapping_room_events(state, event)):
                raise DesktopClaimConflict("Another recording is handling this room")
            if status in {"completed", "failed"}:
                event.pop("desktop_room_claim", None)
                event["stop_reason"] = reason or event.get("stop_reason") or "unknown"
            event.update(status=status, capture_source="desktop", attempted=True)
            return True, {"id": event_id, "status": status}
        return jsonify(core._mutate(owner, update))

    @app.route("/calendar/attendee-copy", methods=["POST", "OPTIONS"])
    def desktop_attendee_copy():
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        data = payload()
        action = data.get("action")
        expected = {"action", "recording_id", "calendar"}
        if action == "prepare":
            expected |= {"size", "content_type"}
        from attendee_copy import MAX_MEDIA_BYTES, CopyConflict, local_copy
        if (action not in ("prepare", "complete") or set(data) != expected
                or not isinstance(data.get("recording_id"), str)
                or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", data["recording_id"])
                or (action == "prepare" and (type(data["size"]) is not int
                    or not 8 <= data["size"] <= MAX_MEDIA_BYTES
                    or data["content_type"] not in ("audio/mp4", "video/mp4")))):
            return jsonify(error="Invalid attendee recording copy request"), 400
        try:
            return jsonify(local_copy(raw_store_for_request(), claims["email"].lower(), claims["sub"], data))
        except (CopyConflict, PreconditionFailed):
            return jsonify(error="Recording copy is pending. Retry the same recording.", retryable=True), 409
        except Exception as error:
            app.logger.warning("Recording copy provider could not be verified (%s, HTTP %s)", *cloud_error_status(error))
            return jsonify(error="Recording copy delivery is temporarily unavailable", retryable=True), 503

    @app.route("/calendar/meetings/<event_id>/<action>", methods=["POST", "OPTIONS"])
    def calendar_action(event_id, action):
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        data = payload()
        if action == "manual-desktop":
            if set(data) != {"recording_enabled_by_user"} or data["recording_enabled_by_user"] is not True:
                raise CalendarMeetingError("Confirm manual recording for this meeting")
            owner = claims["email"].lower()
            core = service()
            def switch(state):
                core._verify_binding(state, claims)
                config = state.get("config") or {}
                event = state.get("events", {}).get(event_id) or {}
                if (not config.get("enabled") or event.get("calendar_id") not in config.get("calendar_ids", [])
                        or not core.grant_active(owner, config) or event.get("attempted") or event.get("execution_id")
                        or event.get("status") not in {"scheduled", "awaiting_consent"}
                        or not cloud_capture_enabled(owner, event.get("join_url"))
                        or _parse_join_end(event) <= datetime.now(UTC)):
                    raise DesktopClaimConflict("This meeting is no longer available for manual recording")
                # The dispatcher reserves only scheduled occurrences, in the same CAS store.
                # No automatic recording permission is granted by changing the route.
                occurrence = owner_occurrence(owner, event)
                copies = [item for item in state["events"].values()
                          if item.get("join_url") and item.get("calendar_id") in config["calendar_ids"]
                          and owner_occurrence(owner, item) == occurrence]
                if any(item.get("attempted") or item.get("execution_id") or item.get("status")
                       not in {"scheduled", "awaiting_consent"} for item in copies):
                    raise DesktopClaimConflict("Another calendar already started this meeting")
                for item in copies:
                    item.update(status="awaiting_consent", manual_desktop=True)
                return True, {"id": event_id, "status": "awaiting_consent", "manual_desktop": True}
            return jsonify(core._mutate(owner, switch))
        if action == "recover":
            original = event_execution(claims, event_id)
            execution = original["execution_id"]
            store = store_for_request()
            key = "executions/" + execution
            current, generation = store.load(key)
            if (not current or not same_account(current.get("owner_id"), claims)
                    or current.get("event_id") != event_id or current.get("status") != "failed"
                    or not has_recovery_media(current)):
                raise CalendarMeetingError("No partial recording is available for recovery")
            if current.get("recover_partial") is not True:
                current.update(recover_partial=True, processing_status="processing", processing_enqueue_needed=True)
                from google.api_core.exceptions import PreconditionFailed
                try:
                    store.cas(key, current, generation)
                except PreconditionFailed:
                    current, _ = store.load(key)
                    if not current or current.get("recover_partial") is not True:
                        raise
            enqueue_processing(store, execution, CloudTasks())
            return jsonify(status=current.get("processing_status", "processing")), 202
        if action == "notion":
            if public_account_access():
                return jsonify(error="Organization delivery is unavailable"), 404
            record = event_execution(claims, event_id)
            if record.get("status") != "completed" or not record.get("audio_generation"):
                raise CalendarMeetingError("Recording audio is not ready")
            if record.get("processing_status") == "calendar_selection_required":
                state, _ = owner_state(claims)
                config = (state or {}).get("config") or {}
                event = (state or {}).get("events", {}).get(event_id) or {}
                selected = config.get("calendar_ids", []) if config.get("enabled") is True else []
                if not selected or (event.get("calendar_id") and event["calendar_id"] not in selected):
                    raise CalendarMeetingError("Select the meeting calendar before retrying notes")
                execution = record["execution_id"]
                store = store_for_request()
                key = "executions/" + execution
                current, generation = store.load(key)
                if current.get("processing_status") == "calendar_selection_required":
                    current.update(processing_status="processing", notion_status="pending", processing_enqueue_needed=True)
                    store.cas(key, current, generation)
                    enqueue_processing(store, execution, CloudTasks())
                record = current
            elif record.get("processing_status") not in PROCESSING_TERMINAL_STATES:
                CloudTasks().schedule_processing(record["execution_id"])
            return jsonify(status=record.get("processing_status", "pending"), url=record.get("notion_url", ""))
        if action == "approve":
            if data.get("participant_consent_attested") is not True:
                raise CalendarMeetingError("Participant consent must be confirmed before joining")
            if not capabilities(claims)["bot"]:
                return jsonify(error="Meeting entry is not configured"), 503
            return jsonify(service().approve(claims, event_id))
        if action == "decline":
            return jsonify(service().decline(claims, event_id))
        return jsonify(error="Unknown meeting action"), 404

    @app.route("/calendar/meetings/<event_id>/artifacts/<kind>", methods=["GET", "OPTIONS"])
    def download_artifact(event_id, kind):
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        record = event_execution(claims, event_id)
        name = {"audio": "system-audio.wav", "video": "recording.mp4", "transcript": "transcript.txt", "summary": "summary.json"}.get(kind)
        if (not name or not record.get("artifacts", {}).get(name)
                or (kind == "audio" and (not record.get("audio_generation") or record.get("event_id") != event_id))
                or (kind == "summary" and not public_account_access() and record.get("recover_partial") is not True)):
            return jsonify(error="Artifact is not available"), 404
        import google.auth
        from google.auth.transport.requests import Request
        from google.cloud import storage
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
        credentials.refresh(Request())
        blob = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + name)
        blob.reload()
        filename = "reel-partial-meeting" if record.get("status") == "failed" else "reel-meeting"
        extension = {"audio": "wav", "video": "mp4", "transcript": "txt", "summary": "json"}[kind]
        video_args = {}
        if kind == "video":
            video_args = {"generation": str(record.get("video_generation") or blob.generation),
                          "response_type": "video/mp4"}
        url = blob.generate_signed_url(version="v4", expiration=timedelta(minutes=5), method="GET",
            service_account_email=os.environ["INTERNAL_SERVICE_ACCOUNT"], access_token=credentials.token,
            response_disposition=f'{"inline" if kind in ("video", "audio") else "attachment"}; filename="{filename}.{extension}"',
            **({"generation": str(record["audio_generation"]), "response_type": "audio/wav"} if kind == "audio" else video_args))
        return jsonify(url=url, expires_in=300)

    @app.route("/calendar/browser", methods=["POST", "OPTIONS"])
    def browser_meeting():
        if request.method == "OPTIONS":
            return "", 204
        claims = calendar_claims()
        data = payload()
        if data.get("participant_consent_attested") is not True:
            raise CalendarMeetingError("Participant consent must be confirmed before joining")
        if not capabilities(claims)["bot"]:
            return jsonify(error="Meeting entry is not configured"), 503
        link = canonical_join_url(data.get("meeting_url"))
        if not link:
            raise CalendarMeetingError("Supported meeting URL required")
        core = service()
        owner = claims["email"].lower()
        now = datetime.now(UTC)
        if not cloud_capture_enabled(owner, link[0]):
            raise CalendarMeetingError("Open Reel on your computer for desktop capture")
        if cloud_requires_calendar():
            state, _ = owner_state(claims)
            config = (state or {}).get("config") or {}
            matches = [event for event in (state or {}).get("events", {}).values()
                       if config.get("enabled") and event.get("calendar_id") in config.get("calendar_ids", [])
                       and event.get("calendar_id") != "browser" and event.get("join_url") == link[0]
                       and event.get("status") != "cancelled"
                       and datetime.fromisoformat(event["start"].replace("Z", "+00:00")) <= now + timedelta(seconds=30)
                       and datetime.fromisoformat(event["end"].replace("Z", "+00:00")) > now]
            if len(matches) > 1:
                matching_fields = ("ical_uid", "organizer_email", "participant_roster", "start", "occurrence_start")
                candidate = matches[0]
                if all(candidate.get(field) for field in matching_fields) and all(
                        all(other.get(field) == candidate[field] for field in matching_fields) for other in matches[1:]):
                    matches = [min(matches, key=lambda item: (not item.get("attempted"),
                               config["calendar_ids"].index(item["calendar_id"]), item["id"]))]
            if len(matches) != 1:
                raise CalendarMeetingError("A current connected Google Calendar occurrence is required")
            event = matches[0]
            status = core.dispatch_callback(claims, event["id"], event["occurrence_start"], event.get("task_generation"))
            if status == "awaiting_consent":
                return jsonify(core.approve(claims, event["id"]))
            if status not in {"requesting_entry", "awaiting_admission", "joined", "recording", "completed", "failed"}:
                raise CalendarMeetingError("This calendar meeting is unavailable for cloud capture")
            return jsonify(id=event["id"], status=status)
        # Same provider link cannot launch a second concurrent bot for this owner.
        event_id = digest(link[0] + "\0" + str(uuid.uuid4()))
        event = {"id": event_id, "title": str(data.get("title") or "Browser meeting")[:200],
                 "start": now.isoformat(), "end": (now + timedelta(hours=3)).isoformat(),
                 "join_url": link[0], "passcode": link[1], "attendees": [owner],
                 "calendar_id": "browser", "status": "dispatching", "attempted": True}
        def reserve(state):
            core._verify_binding(state, claims)
            for previous in state.setdefault("events", {}).values():
                if (previous.get("join_url") == link[0]
                        and previous.get("status") not in {"completed", "failed", "cancelled"}):
                    return False, previous
            state["identity"] = {"owner_email": owner, "owner_uid": _kept_uid(state, claims)}
            state["events"][event_id] = event
            return True, event
        current = core._mutate(owner, reserve)
        if current is event:
            try:
                core.bot_dispatcher(owner, event)
                status = "requesting_entry"
            except Exception:
                # The adapter may have failed after submitting the job. Until a
                # worker confirms departure, this link must suppress another bot.
                status = "requesting_entry"
                event["launch_uncertain"] = True
            def finish(state):
                saved = state.get("events", {}).get(event_id)
                if not saved or saved.get("status") != "dispatching":
                    return False, None
                saved["status"] = status
                if event.get("launch_uncertain"):
                    saved["launch_uncertain"] = True
                return True, None
            core._mutate(owner, finish)
        return jsonify(id=current["id"], status=core._current_status(owner, current["id"]))

    @app.post("/internal/bot/process")
    def process_bot():
        if not internal_identity():
            return jsonify(error="Internal identity required"), 403
        data = payload()
        if set(data) != {"execution_id"}:
            return jsonify(error="Invalid execution"), 400
        try:
            execution = str(uuid.UUID(data["execution_id"]))
            if execution != data["execution_id"]:
                raise ValueError()
            from cloud_processing import process_step
            return jsonify(status=process_step(raw_store_for_request(), execution, CloudTasks()))
        except ValueError:
            return jsonify(error="Execution is unavailable"), 400
        except Exception:
            app.logger.error("Cloud processing failed; retry will reconcile")
            return jsonify(error="Cloud processing is pending"), 503

    @app.post("/internal/calendar/due")
    def due_task():
        if not internal_identity():
            return jsonify(error="Internal identity required"), 403
        data = payload()
        claims = stored_claims(data.get("owner_hash"))
        return jsonify(status=service().dispatch_callback(claims, data.get("event_id"), data.get("start"), data.get("task_generation"),
                                                         desktop_retry=data.get("desktop_retry") is True))

    @app.post("/internal/calendar/sync")
    def sync_calendars():
        if not internal_identity():
            return jsonify(error="Internal identity required"), 403
        store = store_for_request()
        try:
            reconcile_gce_team_queue(store)
        except Exception as error:
            app.logger.warning("Meet host queue reconciliation did not complete; it will retry (%s, HTTP %s)",
                               *cloud_error_status(error))
        try:
            enroll_organization(raw_store_for_request(), calendar_factory)
        except Exception:
            app.logger.warning("Organisation enrolment did not complete; it will retry")
        try:
            queued, queue_failures = reconcile_processing(store, CloudTasks())
        except Exception:
            app.logger.error("Processing reconciliation failed")
            queued, queue_failures = 0, 1
        prefix = store.prefix + "/calendar/" if store.prefix else "calendar/"
        cursor_key = "calendar-sweep/cursor"
        cursor, generation = store.load(cursor_key, timeout=1)
        start = (cursor or {}).get("after", "")
        if not isinstance(start, str) or (start and not start.startswith(prefix)):
            start = ""
        limit = 25
        # Look one item ahead to wrap immediately when the last page is full.
        blobs = list(store.bucket.list_blobs(prefix=prefix, start_offset=start + "\0" if start else prefix,
                                             max_results=limit + 1, page_size=limit + 1, timeout=1, retry=None))
        count, failures = 0, 0
        cursor_step = "update"
        try:
            for blob in blobs[:limit]:
                # Checkpoint before slow owner I/O so a terminated worker cannot pin the sweep.
                generation = advance_calendar_cursor(store, cursor_key, generation, blob.name)
                try:
                    claims = stored_claims(blob.name.rsplit("/", 1)[-1].removesuffix(".json"))
                    config = service().settings(claims)
                    if config and config.get("enabled"):
                        service().sync(claims)
                        count += 1
                except Exception:
                    failures += 1
            if len(blobs) <= limit:
                cursor_step = "wrap"
                advance_calendar_cursor(store, cursor_key, generation, "")
        except PreconditionFailed as error:
            # A different sweep advanced the cursor. Leave its position intact.
            app.logger.info("Calendar sync cursor %s yielded (%s, HTTP %s)", cursor_step, *cloud_error_status(error))
        except Exception as error:
            app.logger.warning("Calendar sync cursor %s could not be confirmed (%s, HTTP %s)",
                               cursor_step, *cloud_error_status(error))
            return jsonify(error="Calendar sync progress is unavailable; retry pending"), 503
        return jsonify(synced=count, failed=failures, processing_queued=queued, processing_failed=queue_failures)

    @app.post("/internal/bot/auth-handoff")
    @app.post("/internal/bot/authorize-entry")
    def authorize_bot_entry():
        data = payload()
        execution = data.get("execution_id", "")
        try:
            if str(uuid.UUID(execution)) != execution:
                raise ValueError
        except (ValueError, AttributeError, TypeError):
            return "", 403
        store = store_for_request()
        record, generation = store.load_fresh("executions/" + execution)
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
        if (not record or record.get("gce_pilot") is not True or not token
                or not hmac.compare_digest(digest(token), record.get("callback_hash", ""))
                or data.get("owner_id") != record.get("owner_id")
                or record["status"] not in {"requesting_entry", "awaiting_admission"}
                or datetime.now(UTC) >= datetime.fromisoformat(record["entry_deadline"])):
            return "", 403

        try:
            target = current_gce_entry_target(store, record, execution)
        except CalendarMeetingError:
            return "", 403
        if not target:
            return "", 403
        if request.path == "/internal/bot/auth-handoff":
            from google.cloud import storage
            standby = gce_overflow_instance(target[0])
            if (not standby or record.get("gce_team") is not True or record["status"] != "requesting_entry"
                    or record.get("sequence", 0) != 0):
                return "", 409
            lock = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + "execution.lock")
            if lock.exists(timeout=2, retry=None):
                return "", 409
            if not record.get("auth_handoff"):
                record["auth_handoff"] = True
                store.cas("executions/" + execution, record, generation)
                print(json.dumps({"severity": "ERROR", "status": "failure_detected", "stage": "google_auth",
                                  "worker": "gce", "execution_id": execution,
                                  "detail": "google_auth_sign_in_required", "standby_requested": True}), flush=True)
                try:
                    gce_start(cloud_session(), standby, execution, allow_stopping=True)
                except Exception:
                    app.logger.warning("Standby start pending calendar reconciliation")
            return "", 202
        try:
            track_gce_worker(store, record, execution, active=True)
        except Exception:
            app.logger.warning("Meet overflow occupancy could not be recorded")
        return "", 204

    @app.post("/internal/bot/video/authorize")
    @app.post("/internal/bot/video")
    def recovered_video():
        data = payload()
        execution = data.get("execution_id")
        try:
            if str(uuid.UUID(execution)) != execution:
                raise ValueError
        except (ValueError, AttributeError, TypeError):
            return "", 403
        store = store_for_request()
        key = "executions/" + execution
        record, generation = store.load(key)
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
        if (not record or not token or not hmac.compare_digest(digest(token), record.get("callback_hash", ""))
                or data.get("owner_id") != record.get("owner_id") or not approved_video(record, execution)
                or not processing_allowed(record)
                or datetime.now(UTC) - datetime.fromisoformat(record["created_at"]) > timedelta(hours=28)):
            return "", 403
        if request.path == "/internal/bot/video/authorize":
            return "", 204
        if (type(data.get("size_bytes")) is not int or data["size_bytes"] <= 0
                or not isinstance(data.get("md5"), str) or not re.fullmatch(r"[A-Za-z0-9+/]{22}==", data["md5"])):
            return "", 400
        already_bound = bool(record.get("video_generation") and record.get("artifacts", {}).get("recording.mp4"))
        try:
            bind_video_generation(record, receipt=data)
        except (NotFound, ValueError):
            return "", 409
        if not already_bound:
            store.cas(key, record, generation)
        return "", 204

    @app.post("/internal/bot/status")
    def bot_status():
        data = payload()
        try:
            execution = str(uuid.UUID(data.get("execution_id", "")))
        except (ValueError, AttributeError, TypeError):
            return jsonify(error="Invalid execution"), 400
        store = store_for_request()
        key = "executions/" + execution
        record, generation = store.load(key)
        token = request.headers.get("Authorization", "").removeprefix("Bearer ")
        if (not record or not token or not hmac.compare_digest(digest(token), record.get("callback_hash", ""))
                or data.get("owner_id") != record["owner_id"]):
            return jsonify(error="Invalid execution identity"), 403
        if datetime.now(UTC) - datetime.fromisoformat(record["created_at"]) > timedelta(hours=5):
            return jsonify(error="Execution callback expired"), 403
        sequence = data.get("sequence")
        if not isinstance(sequence, int) or isinstance(sequence, bool) or sequence < 1:
            return jsonify(error="Invalid callback sequence"), 400
        previous_sequence = record.get("sequence", 0)
        if sequence < previous_sequence or (sequence == previous_sequence and data.get("status") != record["status"]):
            return jsonify(status=record["status"])
        status = data.get("status")
        ordered = ["requesting_entry", "awaiting_admission", "joined", "recording", "completed"]
        if status not in {*ordered, "failed"}:
            return jsonify(error="Invalid execution status"), 400
        old = record["status"]
        if old == "failed" or (old == "completed" and status != "completed"):
            return jsonify(status=old)
        if sequence == previous_sequence and status == "recording":
            # Replays must never make a stopped recorder look alive.
            return jsonify(status=old)
        if status != "failed" and old in ordered and ordered.index(status) < ordered.index(old):
            return jsonify(status=old)
        if status == "completed":
            expected_audio = "gs://" + record.get("output_bucket", "") + "/" + record.get("output_prefix", "") + "system-audio.wav"
            artifact = (data.get("artifacts") or {}).get("system-audio.wav")
            if not isinstance(artifact, dict) or artifact.get("gcs_uri") != expected_audio:
                return jsonify(error="Recording audio is unavailable"), 400
            if not record.get("audio_generation"):
                record["audio_generation"] = bind_audio_generation(record)
            if "captions_generation" not in record:
                expected_captions = expected_audio.removesuffix("system-audio.wav") + "captions.json"
                captions = (data.get("artifacts") or {}).get("captions.json")
                record["captions_generation"] = (bind_captions_generation(record)
                    if isinstance(captions, dict) and captions.get("gcs_uri") == expected_captions else 0)
        if status == "completed" and record.get("processing_status") not in PROCESSING_TERMINAL_STATES:
            record["processing_enqueue_needed"] = True
            if old != "completed":
                from attendee_copy import supported_account
                if supported_account(record.get("owner_email", "")):
                    record.update(attendee_copy_pending=True, attendee_copy={"status": "pending"},
                                  attendee_copy_started_at=time.time())
        record["status"] = status
        record["sequence"] = sequence
        heartbeat = old == status == "recording" and "heartbeat_at" in record
        if status == "recording" and (heartbeat or data.get("heartbeat_enabled") is True):
            record["heartbeat_at"] = time.time()
        if status == "recording" and data.get("audio_warning") == "prolonged_silence":
            record["audio_warning"] = "prolonged_silence"
        else:
            record.pop("audio_warning", None)
        reported = {}
        if isinstance(data.get("artifacts"), dict):
            expected = "gs://" + record.get("output_bucket", "") + "/" + record.get("output_prefix", "")
            reported = {name: True for name, item in data["artifacts"].items()
                        if name in RECOVERY_ASSETS and isinstance(item, dict) and item.get("gcs_uri") == expected + name}
            if reported.get("recording.mp4"):
                if not approved_video(record, execution):
                    reported.pop("recording.mp4")
                elif not record.get("video_generation"):
                    try:
                        bind_video_generation(record)
                    except Exception:
                        reported.pop("recording.mp4")
                        record["video_lookup_pending"] = True
            record.setdefault("artifacts", {}).update(reported)
        if status == "failed":
            record["failure"] = "Meeting entry or capture could not be confirmed"
            detail = data.get("detail")
            if isinstance(detail, str):
                record["local_fallback_allowed"] = detail in LOCAL_BACKUP_CODES
                for category, codes in CLOUD_FAILURE_CODES.items():
                    if detail in codes:
                        record["failure_category"] = category
                        if category == "auth" or detail == CLOUD_QUEUE_EXPIRED:
                            record["failure_code"] = detail
                        break
                # Keep the original failure for attended backup. Recover confirmed,
                # consented team captures through the private partial pipeline.
                # The processing worker revalidates owner, occurrence and media.
                if (old == "recording" and detail in INTERRUPTED_CAPTURE
                        and record.get("gce_team") is True and not public_account_access()
                        and reported and record.get("output_bucket") == os.environ.get("BOT_BUCKET")
                        and record.get("output_prefix") == "reel-meetings/bot/" + digest(record["owner_id"]) + "/" + execution + "/"
                        and not record.get("processing_status")):
                    sidecar = data["artifacts"].get("captions.json")
                    record.update(recover_partial=True, processing_status="processing", processing_enqueue_needed=True,
                                  captions_generation=bind_captions_generation(record)
                                  if isinstance(sidecar, dict) and sidecar.get("gcs_uri") == expected + "captions.json" else 0)
        if status == "completed":
            reason = data.get("detail")
            record["stop_reason"] = reason if isinstance(reason, str) and reason in CLOUD_STOP_REASONS else record.get("stop_reason", "unknown")
        if status == "failed":
            record["stop_reason"] = record.get("failure_category", "unknown")
            record.setdefault("failed_at", datetime.now(UTC).isoformat())
        store.cas(key, record, generation)
        if heartbeat:
            return jsonify(status=status)
        code = record.get("failure_code")
        if status == "failed" and record.get("gce_pilot") is True and code in CLOUD_FAILURE_CODES["auth"]:
            stage = "provider_admission" if code in PROVIDER_ACTION_CODES else "google_auth"
            print(json.dumps({"severity": "ERROR", "status": "failure_detected", "stage": stage,
                              "worker": "gce", "execution_id": execution, "detail": code}), flush=True)
        sync_bot_event_status(store, record, execution, status)
        if status in {"awaiting_admission", "joined", "recording", "completed", "failed"}:
            try:
                track_gce_worker(store, record, execution, active=status not in {"completed", "failed"})
            except Exception:
                app.logger.warning("Meet overflow occupancy could not be updated")
        if status == "failed" and record.get("recover_partial"):
            try:
                enqueue_processing(store, execution, CloudTasks())
            except Exception:
                # The outbox was committed atomically with the terminal status.
                app.logger.warning("Partial recording recovery pending processing sweep")
        if status == "completed":
            enqueue_processing(store, execution, CloudTasks())
            return jsonify(status=status, notion_status=record.get("notion_status", "pending"))
        return jsonify(status=status)
