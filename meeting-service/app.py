"""Private, idempotent Notion bridge for Reel meeting notes."""
import base64
import hashlib
import hmac
import ipaddress
import io
import json
import threading
import math
import os
import re
import time
import uuid
from datetime import UTC, datetime
from urllib.parse import unquote, urlsplit

import httpx
from flask import Flask, Request, Response, jsonify, request

from reel_organization import (explicit_meeting_owner, firebase_project, is_internal_email, meeting_owner_allowed,
                               organization_domain, public_account_access, public_google_account, public_staging_uid_allowed,
                               require_current_team_session, trusted_origins)

MAX_REQUEST = 300 * 1024
MAX_TRANSCRIPT = 95_000


class BridgeError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class NotionError(Exception):
    pass


class NotionHTTPError(NotionError):
    def __init__(self, status):
        self.status = status
        super().__init__(f"Notion request failed ({status})")


class RejectedDelivery(NotionError):
    pass


class UncertainDelivery(NotionError):
    pass


def sha(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def rich(text):
    return [{"type": "text", "text": {"content": text[i:i + 1900]}} for i in range(0, len(text), 1900)]


def blocks(meeting):
    rows = [("heading_2", "Summary"), ("paragraph", meeting["summary"] or "No summary supplied.")]
    if meeting["attendees"]:
        rows.extend([("heading_2", "Attendees"), ("paragraph", ", ".join(meeting["attendees"]))])
    rows.append(("heading_2", "Transcript"))
    transcript = "\n".join(f'[{seg["start"]:.1f}s–{seg["end"]:.1f}s] {seg["text"]}' for seg in meeting["segments"])
    rows.append(("paragraph", transcript or "No transcript supplied."))
    result = []
    for kind, text in rows:
        for i in range(0, len(text), 1900):
            result.append({"object": "block", "type": kind, kind: {"rich_text": rich(text[i:i + 1900])}})
    if len(result) > 100:
        raise BridgeError("Note exceeds Notion's atomic block limit")
    return result


def canonical(items):
    return [{"type": b["type"], "text": "".join(x.get("plain_text", x.get("text", {}).get("content", ""))
            for x in b[b["type"]].get("rich_text", []))} for b in items]


class NotionSink:
    """Notion create and full content readback, copied as a standalone safe sink."""
    def __init__(self, token, transport=None):
        self.client = httpx.Client(base_url="https://api.notion.com/v1/", timeout=30,
            follow_redirects=False, transport=transport,
            headers={"Authorization": "Bearer " + token, "Notion-Version": "2025-09-03"})

    def close(self):
        self.client.close()

    def request(self, method, path, **kwargs):
        response = self.client.request(method, path, **kwargs)
        if not response.is_success:
            raise NotionHTTPError(response.status_code)
        try:
            return response.json()
        except (ValueError, json.JSONDecodeError) as exc:
            raise UncertainDelivery("Notion returned an unreadable response") from exc

    def find(self, target, meeting_id):
        result = self.request("POST", f"data_sources/{target}/query", json={
            "filter": {"property": "Meeting ID", "rich_text": {"equals": meeting_id}}, "page_size": 100})
        pages = result.get("results", [])
        if len(pages) > 1 or result.get("has_more"):
            raise NotionError("Multiple Notion pages match this meeting")
        return pages[0] if pages else None

    def verify(self, page, target, meeting, expected, identity):
        page = self.request("GET", "pages/" + page["id"])
        if page.get("archived") or page.get("in_trash") or page.get("parent", {}).get("data_source_id") != target:
            raise NotionError("Notion page has an unexpected parent or is archived")
        props = page.get("properties", {})
        value = lambda name, kind: "".join(x.get("plain_text", x.get("text", {}).get("content", ""))
            for x in props.get(name, {}).get(kind, []))
        if value("Meeting ID", "rich_text") != identity or value("Name", "title") != meeting["title"]:
            raise NotionError("Notion page properties failed readback")
        actual, cursor = [], None
        for _ in range(20):
            params = {"page_size": 100}
            if cursor:
                params["start_cursor"] = cursor
            data = self.request("GET", "blocks/" + page["id"] + "/children", params=params)
            actual.extend(data["results"])
            if not data.get("has_more"):
                break
            cursor = data["next_cursor"]
        else:
            raise NotionError("Notion readback exceeded pagination bound")
        if canonical(actual) != canonical(expected):
            raise NotionError("Notion content readback mismatch")
        return {"page_id": page["id"], "url": page.get("url", "")}

    def deliver(self, meeting, target, identity, attempted, prepared=None):
        expected = prepared if prepared is not None else blocks(meeting)
        page = self.find(target, identity)
        if not page:
            if attempted:
                raise UncertainDelivery("Prior create is unresolved; no matching page is visible")
            if prepared is None:
                expected = self.preflight(meeting, target)
            try:
                page = self.request("POST", "pages", json={
                    "parent": {"type": "data_source_id", "data_source_id": target},
                    "properties": {"Name": {"title": rich(meeting["title"])},
                        "Meeting ID": {"rich_text": rich(identity)},
                        "Call Date": {"date": {"start": meeting["started_at"]}}}, "children": expected})
            except NotionHTTPError as exc:
                if exc.status in {400, 401, 403, 404, 422, 429}:
                    raise RejectedDelivery("Notion definitively rejected page creation") from exc
                raise UncertainDelivery("Notion create outcome is uncertain") from exc
            except (httpx.HTTPError, NotionError) as exc:
                raise UncertainDelivery("Notion create outcome is uncertain") from exc
        return self.verify(page, target, meeting, expected, identity)

    def preflight(self, meeting, target):
        """Validate atomic content and destination schema before reserving a create attempt."""
        expected = blocks(meeting)
        schema = self.request("GET", "data_sources/" + target).get("properties", {})
        for name, kind in (("Name", "title"), ("Meeting ID", "rich_text"), ("Call Date", "date")):
            if schema.get(name, {}).get("type") != kind:
                raise NotionError(f"Destination requires {name} ({kind})")
        return expected


class GCSStateStore:
    """Small CAS store: each meeting state is one generation-guarded GCS object."""
    def __init__(self, bucket, prefix):
        from google.cloud import storage
        self.bucket = storage.Client().bucket(bucket)
        self.prefix = prefix.strip("/")

    def for_sweep(self):
        # Bound both request I/O and token refresh in the scheduler's time budget.
        from google.auth.transport.requests import AuthorizedSession
        from google.cloud import storage
        original = self.bucket.client
        session = AuthorizedSession(original._credentials, refresh_timeout=1, max_refresh_attempts=0)
        client = storage.Client(project=original.project, credentials=original._credentials, _http=session)
        bounded = object.__new__(GCSStateStore)
        bounded.bucket = client.bucket(self.bucket.name)
        bounded.prefix = self.prefix
        return bounded

    def remove_private(self, key, generation=None):
        from google.api_core.exceptions import NotFound
        try:
            self._blob(key).delete(if_generation_match=generation)
        except NotFound:
            pass

    def _blob(self, key):
        name = f"{self.prefix}/{key}.json" if self.prefix else f"{key}.json"
        return self.bucket.blob(name)

    def load(self, key, *, timeout=None):
        from google.api_core.exceptions import NotFound, PreconditionFailed

        # Keep the original two requests' time budget for bounded callers.
        deadline = None if timeout is None else time.monotonic() + 2 * timeout

        def options():
            if deadline is None:
                return {}
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise BridgeError("Meeting state is temporarily unavailable", 503)
            return {"timeout": min(timeout, remaining), "retry": None}

        for _ in range(2):
            # A reloaded blob's media URL is pinned, so refresh with a new blob.
            blob = self._blob(key)
            try:
                blob.reload(**options())
            except NotFound:
                return None, 0
            generation = int(blob.generation)
            try:
                contents = blob.download_as_bytes(if_generation_match=generation, **options())
            except (NotFound, PreconditionFailed):
                continue
            data = json.loads(contents)
            if not isinstance(data, dict):
                raise TypeError("Receipt state is not an object")
            return data, generation
        raise BridgeError("Meeting state changed while being read", 503)

    def cas(self, key, state, generation, *, timeout=None):
        blob = self._blob(key)
        options = {} if timeout is None else {"timeout": timeout, "retry": None}
        blob.upload_from_string(json.dumps(state, separators=(",", ":")), content_type="application/json",
                                if_generation_match=generation, **options)
        # The upload response sets the generation of this write. A subsequent
        # reload can observe a replacement written by another request.
        return int(blob.generation)


SHARE_ATTEMPT_WINDOW = 300
SHARE_ATTEMPT_LIMIT = 240
SHARE_CLIENT_WINDOW = 60
SHARE_CLIENT_LIMIT = 20


def reserve_share_attempt(store, path, now, limit, window):
    from google.api_core.exceptions import PreconditionFailed

    for _ in range(4):
        state, generation = store.load(path, timeout=2)
        ends_at = state["ends_at"] if state else 0
        count = state["count"] if state else 0
        if ends_at <= now:
            ends_at, count = now + window, 0
        if count >= limit:
            return ends_at - now, ends_at
        try:
            store.cas(path, {"ends_at": ends_at, "count": count + 1}, generation, timeout=2)
            return 0, ends_at
        except PreconditionFailed:
            continue
    raise BridgeError("Password check is temporarily unavailable", 503)


def release_successful_share_attempt(store, path, ends_at):
    from google.api_core.exceptions import PreconditionFailed

    for _ in range(3):
        state, generation = store.load(path, timeout=2)
        if not state or state["ends_at"] != ends_at or state["count"] < 1:
            return
        try:
            store.cas(path, {"ends_at": ends_at, "count": state["count"] - 1}, generation, timeout=2)
            return
        except PreconditionFailed:
            continue


def mint_protected_share_grant(email, room, now, expires_at):
    import google.auth
    from google.auth import iam, jwt
    from google.auth.transport.requests import Request as GoogleAuthRequest

    credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    signer = iam.Signer(GoogleAuthRequest(), credentials, email)
    return jwt.encode(signer, {
        "iss": email,
        "sub": email,
        "aud": "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit",
        "iat": now,
        "exp": min(now + 300, expires_at // 1000),
        "uid": "recording-viewer-" + sha(room),
        "claims": {"reelShareRoom": room, "reelShareExpiresMillis": expires_at},
    }).decode("ascii")


SHARE_MEDIA = {
    "video.mp4": "video/mp4", "trimmed.mp4": "video/mp4", "meta.json": "application/json",
    "transcript.json": "application/json", "transcript.txt": "text/plain; charset=utf-8",
    "thumb.jpg": "image/jpeg", "video.m3u8": "application/vnd.apple.mpegurl", "init.mp4": "video/mp4",
}
SHARE_MEDIA_COOKIE = "__Secure-ReelShare"


def protected_share_key(password, stub):
    kdf = stub.get("kdf")
    if not isinstance(kdf, dict) or kdf.get("name") != "PBKDF2" or kdf.get("hash") != "SHA-256":
        raise ValueError("Invalid protected-share password settings")
    salt = kdf.get("salt")
    iterations = kdf.get("iterations")
    if (not isinstance(salt, str) or not re.fullmatch(r"[a-f0-9]{32}", salt)
            or type(iterations) is not int or not 1 <= iterations <= 1_000_000 or kdf.get("keyBytes") != 16):
        raise ValueError("Invalid protected-share password settings")
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), iterations, dklen=16).hex()


def protected_share_expiry(metadata, now):
    ends_at = (now + 900) * 1000
    if metadata.get("expiresAt") is not None:
        expiry = datetime.fromisoformat(metadata["expiresAt"])
        if expiry.tzinfo is None:
            raise ValueError("Invalid protected-share expiry")
        ends_at = min(ends_at, int(expiry.timestamp() * 1000))
    return ends_at


def set_share_media_cookie(response, media_secret, share_id, key, salt, expires_at, now):
    from cryptography.fernet import Fernet

    ticket = Fernet(media_secret).encrypt(json.dumps(
        {"id": share_id, "key": key, "salt": salt, "exp": expires_at}, separators=(",", ":")
    ).encode()).decode("ascii")
    response.set_cookie(SHARE_MEDIA_COOKIE, ticket, path=f"/protected-share/media/{share_id}/",
                        secure=True, httponly=True, samesite="Lax", max_age=expires_at // 1000 - now)
    return response


def protected_share_firestore():
    database = os.getenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE")
    if not database:
        return None
    if not firebase_project() or not re.fullmatch(r"[a-z][a-z0-9-]*|\(default\)", database):
        raise ValueError("Invalid protected-share Firestore configuration")
    from google.cloud import firestore

    return firestore.Client(project=firebase_project(), database=database)


def protected_room_is_current(share_id, room):
    database = protected_share_firestore()
    if database is None:
        raise ValueError("Protected-share Firestore is required")
    pointer = database.collection("protectedShareRooms").document(share_id).get(timeout=2)
    return pointer.exists and pointer.to_dict().get("room") == room


def register_verified_room_viewer(database, share_id, room, uid, expires_at):
    from google.cloud import firestore

    pointer = database.collection("protectedShareRooms").document(share_id)
    viewer = pointer.collection("viewers").document(uid)

    @firestore.transactional
    def write(transaction):
        state = pointer.get(transaction=transaction, timeout=2)
        if not state.exists or state.to_dict().get("room") != room:
            return False
        transaction.set(viewer, {"room": room, "expiresAt": datetime.fromtimestamp(expires_at / 1000, UTC)})
        return True

    return write(database.transaction(max_attempts=3))


def current_share_media_ticket(bucket, media_secret, token, share_id):
    from cryptography.fernet import Fernet

    ticket = json.loads(Fernet(media_secret).decrypt(token, ttl=900))
    if ticket["id"] != share_id or ticket["exp"] <= time.time_ns() // 1_000_000:
        return None
    stub = protected_share_metadata(bucket, f"reel/v/{share_id}/meta.json")
    if (not stub or stub.get("id") != share_id or stub.get("locked") is not True
            or stub.get("kdf", {}).get("salt") != ticket["salt"]):
        return None
    if not protected_room_is_current(share_id, f'{share_id}-{ticket["key"]}'):
        return None
    return ticket


def load_owned_share_object(bucket_name, share_id, key, file, uid, nonce):
    from google.api_core.exceptions import NotFound
    from google.cloud import storage

    bucket = storage.Client().bucket(bucket_name)
    base = f"reel/v/{share_id}/"
    canonical = bucket.blob(base + "meta.json")
    try:
        canonical.reload(timeout=2, retry=None)
        if (canonical.metadata or {}).get("ownerUid") != uid:
            raise BridgeError("Recording access denied", 403)
    except NotFound:
        # A newly bound publisher can prove ownership before its first metadata upload.
        expected = "r2" + sha(f"reel-owner-v2:{uid}:{nonce}")[:38] if nonce else None
        if expected != share_id:
            raise BridgeError("Recording access denied", 403) from None
    target = bucket.blob(base + (f"k/{key}/" if key else "") + file)
    try:
        target.reload(timeout=2, retry=None)
    except NotFound:
        return None
    if (target.metadata or {}).get("ownerUid") != uid:
        raise BridgeError("Recording access denied", 403)
    return target


def owner_share_object_exists(bucket_name, share_id, key, file, uid, nonce):
    return load_owned_share_object(bucket_name, share_id, key, file, uid, nonce) is not None


def update_owner_share_object(bucket_name, share_id, key, file, uid, nonce, updates, *, required=False):
    from google.api_core.exceptions import NotFound, PreconditionFailed

    for _ in range(3):
        blob = load_owned_share_object(bucket_name, share_id, key, file, uid, nonce)
        if blob is None:
            if required or not updates:
                raise BridgeError("Uploaded recording file is unavailable", 404)
            return
        metadata = dict(blob.metadata)
        token_name = "firebaseStorageDownloadTokens"
        if token_name in metadata:
            metadata[token_name] = None
        if "expiresAt" in updates:
            metadata["expiresAt"] = updates["expiresAt"]
        snapshot = share_snapshot(blob)
        blob.metadata = metadata
        if key or ("expiresAt" in updates and updates["expiresAt"] is not None):
            blob.cache_control = "private, no-store"
        try:
            blob.patch(**snapshot)
            return
        except (NotFound, PreconditionFailed):
            continue
    raise BridgeError("Recording changed; retry the update", 409)


def verified_share_user(authorization):
    project = firebase_project()
    if not authorization.startswith("Bearer ") or not project:
        raise BridgeError("Authentication required", 401)
    try:
        claims = _verified_token(authorization[7:], project)
    except Exception:
        raise BridgeError("Invalid Firebase token", 401) from None
    uid = claims.get("sub")
    if (claims.get("iss") != f"https://securetoken.google.com/{project}" or claims.get("aud") != project
            or not isinstance(uid, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", uid)
            or claims.get("email_verified") is not True
            or not (public_google_account(claims) if public_account_access() else is_internal_email(claims.get("email")))):
        raise BridgeError("Recording access denied", 403)
    try:
        require_current_team_session(project, claims, authorization[7:])
    except Exception:
        raise BridgeError("Invalid Firebase token", 401) from None
    return uid


def protected_share_blob(bucket_name, path):
    from google.api_core.exceptions import NotFound
    from google.cloud import storage

    blob = storage.Client().bucket(bucket_name).blob(path)
    try:
        blob.reload(timeout=2, retry=None)
    except NotFound:
        return None
    expires_at = (blob.metadata or {}).get("expiresAt")
    if expires_at is not None and int(expires_at) <= time.time_ns() // 1_000_000:
        return None
    return blob


def share_snapshot(blob):
    return {"if_generation_match": int(blob.generation), "if_metageneration_match": int(blob.metageneration),
            "timeout": 2, "retry": None}


def protected_share_metadata(bucket_name, path):
    from google.api_core.exceptions import NotFound, PreconditionFailed

    blob = protected_share_blob(bucket_name, path)
    if blob is None:
        return None
    if blob.size is None or blob.size > 256 * 1024:
        raise ValueError("Invalid metadata size")
    try:
        result = json.loads(blob.download_as_bytes(**share_snapshot(blob)))
    except (NotFound, PreconditionFailed):
        return None
    if not isinstance(result, dict):
        raise ValueError("Invalid recording metadata")
    return result


def rewrite_protected_playlist(raw, bucket, base):
    def media_name(uri):
        parsed = urlsplit(uri)
        expected = f"/v0/b/{bucket}/o/{base}"
        path = unquote(parsed.path)
        if parsed.scheme != "https" or parsed.netloc != "firebasestorage.googleapis.com" or not path.startswith(expected):
            raise ValueError("Unexpected protected playlist URI")
        name = path.removeprefix(expected)
        if name != "init.mp4" and not re.fullmatch(r"seg[0-9]{5,6}\.m4s", name):
            raise ValueError("Unexpected protected playlist file")
        return name

    lines = []
    for line in raw.decode("utf-8").splitlines():
        if line.startswith("#EXT-X-MAP:"):
            match = re.fullmatch(r'#EXT-X-MAP:URI="([^"]+)"', line)
            if not match:
                raise ValueError("Unexpected protected playlist init segment")
            line = f'#EXT-X-MAP:URI="{media_name(match[1])}"'
        elif line and not line.startswith("#"):
            line = media_name(line)
        elif "URI=" in line:
            raise ValueError("Unexpected protected playlist tag")
        lines.append(line)
    return ("\n".join(lines) + "\n").encode()


def protected_media_response(blob, file, content_type, bucket, base):
    size = int(blob.size)
    snapshot = share_snapshot(blob)
    if file == "video.m3u8":
        if size > 1_000_000:
            raise ValueError("Invalid protected playlist size")
        body = rewrite_protected_playlist(blob.download_as_bytes(**snapshot), bucket, base)
        return Response(body, mimetype=content_type)

    start, end = 0, size - 1
    etag = f'"gcs-{blob.generation}-{blob.metageneration}"'
    byte_range = request.headers.get("Range")
    if request.headers.get("If-Range", etag) != etag:
        byte_range = None
    if byte_range:
        match = re.fullmatch(r"bytes=([0-9]{0,15})-([0-9]{0,15})", byte_range)
        if match and (match[1] or match[2]):
            if match[1]:
                start = int(match[1])
                end = min(end, int(match[2])) if match[2] else end
            else:
                start = max(0, size - int(match[2]))
        if not match or not (match[1] or match[2]) or start > end:
            return Response(status=416, headers={"Content-Range": f"bytes */{size}"})
    length = max(0, end - start + 1)
    headers = {"Accept-Ranges": "bytes", "Content-Length": str(length), "ETag": etag}
    if file in {"video.mp4", "trimmed.mp4"} and request.args.get("download") == "1":
        disposition = getattr(blob, "content_disposition", None)
        if not disposition or not re.fullmatch(r"attachment; [ -~]{1,950}", disposition, flags=re.IGNORECASE):
            disposition = 'attachment; filename="recording.mp4"'
        headers["Content-Disposition"] = disposition
    if byte_range:
        headers["Content-Range"] = f"bytes {start}-{end}/{size}"

    def chunks():
        with blob.open("rb", chunk_size=1024 * 1024, **snapshot) as source:
            source.seek(start)
            remaining = length
            while remaining:
                chunk = source.read(min(remaining, 1024 * 1024))
                if not chunk:
                    raise IOError("Protected media ended before its declared length")
                remaining -= len(chunk)
                yield chunk

    body = () if request.method == "HEAD" or not length else chunks()
    return Response(body, status=206 if byte_range else 200, headers=headers, content_type=content_type)


def validate(payload):
    if not isinstance(payload, dict) or set(payload) != {"id", "title", "started_at", "attendees", "summary", "segments"}:
        raise BridgeError("Meeting payload has missing or unsupported fields")
    try:
        payload["id"] = str(uuid.UUID(payload["id"]))
    except (ValueError, TypeError, AttributeError):
        raise BridgeError("id must be a UUID")
    if not isinstance(payload["title"], str) or not payload["title"].strip() or len(payload["title"]) > 200:
        raise BridgeError("title must contain 1 to 200 characters")
    try:
        dt = datetime.fromisoformat(payload["started_at"])
        if dt.tzinfo is None:
            raise ValueError()
    except (ValueError, AttributeError, TypeError):
        raise BridgeError("started_at must be an ISO8601 timestamp with timezone")
    if not isinstance(payload["attendees"], list) or len(payload["attendees"]) > 100 or any(not isinstance(x, str) or len(x) > 320 for x in payload["attendees"]):
        raise BridgeError("attendees must be a list of email strings")
    if any("@" not in x for x in payload["attendees"]):
        raise BridgeError("attendees must contain email addresses")
    if not isinstance(payload["summary"], str) or len(payload["summary"]) > MAX_TRANSCRIPT:
        raise BridgeError("summary is invalid")
    if not isinstance(payload["segments"], list) or len(payload["segments"]) > 5000:
        raise BridgeError("segments must be a list of at most 5000 entries")
    total, previous_start, previous_end = 0, -1, -1
    for segment in payload["segments"]:
        if not isinstance(segment, dict) or set(segment) != {"start", "end", "text"}:
            raise BridgeError("Each segment requires start, end, and text")
        start, end, text = segment["start"], segment["end"], segment["text"]
        if not isinstance(start, (int, float)) or isinstance(start, bool) or not isinstance(end, (int, float)) or isinstance(end, bool):
            raise BridgeError("Segment times must be numbers")
        if (not math.isfinite(start) or not math.isfinite(end) or start < 0 or end > 172800 or end < start
                or start < previous_start or end < previous_end):
            raise BridgeError("Segment times must be finite and ordered")
        if not isinstance(text, str):
            raise BridgeError("Segment text must be a string")
        total += len(text)
        previous_start, previous_end = start, end
    if total > MAX_TRANSCRIPT:
        raise BridgeError("Transcript exceeds 95000 characters")
    return payload


def parse_started_at(value):
    try:
        dt = datetime.fromisoformat(value)
        if dt.tzinfo is None:
            raise ValueError()
        return dt
    except (ValueError, AttributeError, TypeError):
        raise BridgeError("started_at must be an ISO8601 timestamp with timezone")


def validate_index_entry(payload):
    fields = {"id", "title", "started_at", "duration_seconds", "transcript_status"}
    if not isinstance(payload, dict) or set(payload) - fields - {"share_id", "recording_source", "interrupted"} or not fields <= payload.keys():
        raise BridgeError("Meeting metadata has missing or unsupported fields")
    try:
        payload["id"] = str(uuid.UUID(payload["id"]))
    except (ValueError, TypeError, AttributeError):
        raise BridgeError("id must be a UUID")
    if not isinstance(payload["title"], str) or not payload["title"].strip() or len(payload["title"]) > 200:
        raise BridgeError("title must contain 1 to 200 characters")
    parse_started_at(payload["started_at"])
    duration = payload["duration_seconds"]
    if (not isinstance(duration, (int, float)) or isinstance(duration, bool) or not math.isfinite(duration)
            or duration < 0 or duration > 172800):
        raise BridgeError("duration_seconds must be finite and between 0 and 172800")
    if payload["transcript_status"] not in {"pending", "ready", "failed", "none"}:
        raise BridgeError("transcript_status must be pending, ready, failed, or none")
    if "share_id" in payload and (not isinstance(payload["share_id"], str)
            or not re.fullmatch(r"[a-z0-9]{16,40}", payload["share_id"])):
        raise BridgeError("share_id must be 16 to 40 lowercase alphanumeric characters")
    if "recording_source" in payload and payload["recording_source"] not in {"mac", "browser"}:
        raise BridgeError("recording_source must be mac or browser")
    if "interrupted" in payload and not isinstance(payload["interrupted"], bool):
        raise BridgeError("interrupted must be a boolean")
    return payload


def validate_index_state(state):
    if not isinstance(state, dict) or set(state) != {"meetings"} or not isinstance(state["meetings"], list):
        raise BridgeError("Stored meeting index is corrupt", 503)
    if len(state["meetings"]) > 200:
        raise BridgeError("Stored meeting index exceeds its limit", 503)
    for entry in state["meetings"]:
        if (not isinstance(entry, dict)
                or set(entry) - {"id", "title", "started_at", "duration_seconds", "transcript_status",
                                 "share_id", "recording_source", "notion_url", "notion_page_id", "notion_verified", "interrupted"}
                or not {"id", "title", "started_at", "duration_seconds", "transcript_status"} <= entry.keys()):
            raise BridgeError("Stored meeting index is corrupt", 503)
        try:
            uuid.UUID(entry["id"])
            parse_started_at(entry["started_at"])
            if (not isinstance(entry["title"], str) or len(entry["title"]) > 200
                    or not isinstance(entry["duration_seconds"], (int, float))
                    or not math.isfinite(entry["duration_seconds"]) or not 0 <= entry["duration_seconds"] <= 172800
                    or entry["transcript_status"] not in {"pending", "ready", "failed", "none"}):
                raise ValueError("invalid meeting metadata")
            if "notion_verified" in entry and entry["notion_verified"] is not True:
                raise ValueError("invalid receipt flag")
            if any(k in entry and not isinstance(entry[k], str) for k in ("notion_url", "notion_page_id")):
                raise ValueError("invalid receipt")
            if "share_id" in entry and (not isinstance(entry["share_id"], str)
                    or not re.fullmatch(r"[a-z0-9]{16,40}", entry["share_id"])):
                raise ValueError("invalid share id")
            if "recording_source" in entry and entry["recording_source"] not in {"mac", "browser"}:
                raise ValueError("invalid recording source")
        except (ValueError, TypeError, KeyError, BridgeError) as exc:
            raise BridgeError("Stored meeting index is corrupt", 503) from exc
    return state["meetings"]


def sort_index(entries):
    return sorted(entries, key=lambda item: parse_started_at(item["started_at"]).astimezone(UTC), reverse=True)[:200]


def allowed_email(email, speech=False):
    if speech:
        return (explicit_meeting_owner(email)
                or (os.getenv("REEL_SPEECH_ALLOWED_DOMAIN") == organization_domain() and is_internal_email(email)))
    return meeting_owner_allowed(email)


def allowed_claims(claims, speech=False):
    if public_account_access():
        return not speech and public_google_account(claims) and public_staging_uid_allowed(claims["sub"])
    return allowed_email(str(claims.get("email", "")).lower(), speech)


_VERIFIED_TOKENS = {}
_VERIFIED_LOCK = threading.Lock()
_CERT_SESSION = None


def _verified_token(token, project):
    """Verify a Firebase ID token, reusing the result until the token expires.

    Signature checks need Google's public certificates; fetching them on every
    request added a network round trip to each calendar call.
    """
    global _CERT_SESSION
    key = hashlib.sha256((project + "\0" + token).encode()).hexdigest()
    now = time.time()
    with _VERIFIED_LOCK:
        cached = _VERIFIED_TOKENS.get(key)
        if cached and cached[0] > now + 30:
            return dict(cached[1])
    from google.auth.transport.requests import Request as GoogleAuthRequest
    from google.oauth2 import id_token
    import requests
    if _CERT_SESSION is None:
        _CERT_SESSION = requests.Session()
    claims = id_token.verify_firebase_token(token, GoogleAuthRequest(session=_CERT_SESSION), audience=project)
    expires = float(claims.get("exp", 0) or 0)
    with _VERIFIED_LOCK:
        if len(_VERIFIED_TOKENS) > 2000:
            for stale in [k for k, (exp, _) in _VERIFIED_TOKENS.items() if exp <= now] or list(_VERIFIED_TOKENS)[:1000]:
                _VERIFIED_TOKENS.pop(stale, None)
        _VERIFIED_TOKENS[key] = (expires, dict(claims))
    return claims


def verify_firebase(token, speech=False):
    project = firebase_project()
    if not project:
        raise BridgeError("Invalid Firebase token", 401)
    claims = _verified_token(token, project)
    if claims.get("iss") != f"https://securetoken.google.com/{project}" or claims.get("aud") != project:
        raise BridgeError("Invalid Firebase token", 401)
    if not claims.get("sub") or claims.get("email_verified") is not True:
        raise BridgeError("Verified Firebase account required", 401)
    if not allowed_claims(claims, speech):
        raise BridgeError("Account is not allowed", 403)
    require_current_team_session(project, claims, token)
    return claims


class MemoryRequest(Request):
    def _get_file_stream(self, total_content_length, content_type, filename=None, content_length=None):
        return io.BytesIO()


def create_app(auth_verifier=None, store=None, sink_factory=None, speech_transport=None):
    app = Flask(__name__)
    from speech import MAX_SPEECH_REQUEST
    app.request_class = MemoryRequest
    app.config["MAX_CONTENT_LENGTH"] = MAX_SPEECH_REQUEST
    app.config["MAX_FORM_MEMORY_SIZE"] = MAX_SPEECH_REQUEST

    @app.before_request
    def limit_request():
        if request.path == "/protected-share/unlock":
            request.max_content_length = 16 * 1024
        elif request.endpoint == "private_meeting":
            request.max_content_length = 6 * 1024 * 1024
        elif request.path == "/summary":
            request.max_content_length = 3 * 1024 * 1024
        elif request.path != "/transcription":
            request.max_content_length = MAX_REQUEST
    app.config["JSON_SORT_KEYS"] = True
    uses_default_auth = auth_verifier is None
    auth_verifier = auth_verifier or verify_firebase

    def cors():
        return request.headers.get("Origin", "") in trusted_origins()

    def authenticated_claims(speech=False):
        auth = request.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or len(auth) <= 7:
            raise BridgeError("Authentication required", 401)
        try:
            claims = verify_firebase(auth[7:], speech=speech) if uses_default_auth else auth_verifier(auth[7:])
        except BridgeError:
            raise
        except Exception:  # noqa: BLE001 - verifier details must not escape the auth boundary
            raise BridgeError("Invalid Firebase token", 401)
        project = firebase_project()
        if (not project
                or claims.get("iss") != f"https://securetoken.google.com/{project}" or claims.get("aud") != project
                or not isinstance(claims.get("sub"), str) or not claims["sub"]
                or claims.get("email_verified") is not True or not allowed_claims(claims, speech)):
            raise BridgeError("Verified allowed account required", 403)
        return claims

    def update_index(claims, operation, entry=None, meeting_id=None, state_store_override=None):
        key = "index/" + sha(claims["sub"])
        index_store = state_store_override or state_store_for_request()
        for _ in range(3):
            try:
                state, generation = index_store.load(key)
                entries = [] if state is None else validate_index_state(state)
            except BridgeError:
                raise
            except Exception as exc:
                raise BridgeError("Meeting index is unavailable", 503) from exc
            entries = list(entries)
            if operation == "upsert":
                old = next((item for item in entries if item["id"] == entry["id"]), None)
                merged = dict(entry)
                if old:
                    for field in ("share_id", "recording_source", "notion_url", "notion_page_id", "notion_verified"):
                        if field in old:
                            merged[field] = old[field]
                    entries = [item for item in entries if item["id"] != entry["id"]]
                entries.append(merged)
            elif operation == "delete":
                if not any(item["id"] == meeting_id for item in entries):
                    raise BridgeError("Meeting not found", 404)
                entries = [item for item in entries if item["id"] != meeting_id]
            try:
                index_store.cas(key, {"meetings": sort_index(entries)}, generation)
                return sort_index(entries)
            except BridgeError:
                raise
            except Exception:  # noqa: BLE001,S112 - bounded CAS retry is safe for metadata only
                continue
        raise BridgeError("Meeting index changed concurrently; retry the request", 503)

    def state_store_for_request():
        if store is not None:
            return store
        bucket = os.getenv("RECEIPT_BUCKET", "")
        if not bucket:
            raise BridgeError("Meeting index is not configured", 503)
        return GCSStateStore(bucket, os.getenv("RECEIPT_PREFIX", ""))

    @app.after_request
    def add_cors(response):
        origin = request.headers.get("Origin", "")
        protected_route = request.path.startswith("/protected-share/")
        if protected_route or request.path.startswith("/clips/") or request.endpoint == "private_meeting":
            response.headers["Cache-Control"] = "no-store"
            response.headers["X-Content-Type-Options"] = "nosniff"
        if cors():
            if request.path.startswith("/clips/"):
                response.headers["Access-Control-Expose-Headers"] = "Accept-Ranges, Content-Range, ETag"
            if protected_route:
                response.headers["Access-Control-Allow-Credentials"] = "true"
                response.headers["Access-Control-Expose-Headers"] = "Accept-Ranges, Content-Range, ETag"
            response.headers["Access-Control-Allow-Origin"] = origin
            response.headers["Vary"] = "Origin"
            response.headers["Access-Control-Allow-Headers"] = (
                "Authorization, Content-Type, Range, If-Range" if protected_route or request.path.startswith("/clips/") else "Authorization, Content-Type"
            )
            response.headers["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS"
        return response

    @app.errorhandler(413)
    def too_large(_):
        return jsonify(error="Request too large"), 413

    @app.errorhandler(BridgeError)
    def bridge_error(exc):
        return jsonify(error=str(exc)), exc.status

    @app.get("/health")
    def health():
        return jsonify(status="ok")

    @app.post("/protected-share/unlock")
    def unlock_protected_share():
        from cryptography.fernet import Fernet

        bucket = os.getenv("REEL_PROTECTED_SHARE_BUCKET")
        edge_secret = os.getenv("REEL_PROTECTED_SHARE_INGRESS_TOKEN", "")
        signer = os.getenv("REEL_PROTECTED_SHARE_SIGNER", "")
        media_secret = os.getenv("REEL_PROTECTED_SHARE_MEDIA_SECRET", "")
        project = firebase_project()
        if (not bucket or not os.getenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE") or not project
                or not re.fullmatch(r"[a-z0-9][a-z0-9-]{4,28}[a-z0-9]@" + re.escape(project) + r"\.iam\.gserviceaccount\.com", signer)):
            return jsonify(error="Password check is unavailable"), 503
        try:
            Fernet(media_secret)
        except (ValueError, TypeError):
            return jsonify(error="Password check is unavailable"), 503
        if len(edge_secret) < 32:
            return jsonify(error="Password check requires approved ingress"), 503
        if not cors():
            return jsonify(error="Origin not allowed"), 403
        edge_token = request.headers.get("X-Reel-Share-Edge", "").encode()
        if not hmac.compare_digest(edge_token, edge_secret.encode()):
            return jsonify(error="Password check requires approved ingress"), 403
        try:
            client_ip = ipaddress.ip_address(request.headers.get("X-Reel-Client-IP", ""))
        except ValueError:
            return jsonify(error="Password check requires approved ingress"), 403
        if client_ip.version == 6 and client_ip.ipv4_mapped:
            client_ip = client_ip.ipv4_mapped
        client_network = str(ipaddress.ip_network(f"{client_ip}/{32 if client_ip.version == 4 else 64}", strict=False))
        client_key = hmac.new(edge_secret.encode(), client_network.encode(), hashlib.sha256).hexdigest()
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or set(body) != {"id", "password"}:
            return jsonify(error="Invalid request"), 400
        share_id, password = body["id"], body["password"]
        if (not isinstance(share_id, str) or not re.fullmatch(r"[a-z0-9]{16,40}", share_id)
                or not isinstance(password, str) or not 1 <= len(password) <= 4096):
            return jsonify(error="Invalid request"), 400
        try:
            store = state_store_for_request()
            now = int(time.time())
            retry_after, _ = reserve_share_attempt(store, "share-unlock/client/" + client_key,
                                                   now, SHARE_CLIENT_LIMIT, SHARE_CLIENT_WINDOW)
            if retry_after:
                return jsonify(error="Try again later"), 429, {"Retry-After": str(retry_after)}
            base = f"reel/v/{share_id}/"
            stub = protected_share_metadata(bucket, base + "meta.json")
            if not stub or stub.get("id") != share_id or stub.get("locked") is not True:
                return jsonify(error="Link unavailable"), 404
            recording_budget = "share-unlock/recording/" + share_id
            retry_after, ends_at = reserve_share_attempt(store, recording_budget, now,
                                                         SHARE_ATTEMPT_LIMIT, SHARE_ATTEMPT_WINDOW)
            if retry_after:
                return jsonify(error="Try again later"), 429, {"Retry-After": str(retry_after)}
            key = protected_share_key(password, stub)
            metadata = protected_share_metadata(bucket, base + f"k/{key}/meta.json")
            if (not metadata or metadata.get("id") != share_id or metadata.get("locked") is not True
                    or metadata.get("room") != f"{share_id}-{key}" or "kdf" in metadata
                    or not protected_room_is_current(share_id, metadata["room"])):
                return jsonify(error="Link unavailable"), 404
            try:
                release_successful_share_attempt(store, recording_budget, ends_at)
            except Exception:
                # The verification still consumed an attempt. A later window can reset it.
                pass
            expires_at = protected_share_expiry(metadata, now)
            if expires_at // 1000 <= now:
                return jsonify(error="Link unavailable"), 404
            grant = mint_protected_share_grant(signer, metadata["room"], now, expires_at)
            salt = stub.get("kdf", {}).get("salt")
            if not isinstance(salt, str) or not re.fullmatch(r"[a-f0-9]{32}", salt):
                return jsonify(error="Link unavailable"), 404
            response = jsonify(metadata=metadata, grant=grant, grantExpiresAt=expires_at, mediaGateway=True)
            return set_share_media_cookie(response, media_secret, share_id, key, salt, expires_at, now)
        except Exception:
            return jsonify(error="Password check is temporarily unavailable"), 503

    @app.get("/protected-share/media/<share_id>/<file>")
    def get_protected_media(share_id, file):
        from cryptography.fernet import InvalidToken
        from google.api_core.exceptions import NotFound, PreconditionFailed

        bucket = os.getenv("REEL_PROTECTED_SHARE_BUCKET")
        media_secret = os.getenv("REEL_PROTECTED_SHARE_MEDIA_SECRET")
        token = request.cookies.get(SHARE_MEDIA_COOKIE)
        content_type = SHARE_MEDIA.get(file)
        if content_type is None and re.fullmatch(r"seg[0-9]{5,6}\.m4s", file):
            content_type = "video/iso.segment"
        if not bucket or not media_secret or not token or not content_type or not re.fullmatch(r"[a-z0-9]{16,40}", share_id):
            return "", 404
        try:
            ticket = current_share_media_ticket(bucket, media_secret, token, share_id)
            if ticket is None:
                return "", 404
            base = f'reel/v/{share_id}/k/{ticket["key"]}/'
            blob = protected_share_blob(bucket, base + file)
            if not blob:
                return "", 404
            return protected_media_response(blob, file, content_type, bucket, base)
        except (InvalidToken, NotFound, PreconditionFailed):
            return "", 404
        except Exception:
            return "", 503

    @app.post("/protected-share/media/<share_id>/renew")
    def renew_protected_media(share_id):
        from cryptography.fernet import InvalidToken
        from google.api_core.exceptions import NotFound, PreconditionFailed

        bucket = os.getenv("REEL_PROTECTED_SHARE_BUCKET")
        media_secret = os.getenv("REEL_PROTECTED_SHARE_MEDIA_SECRET")
        token = request.cookies.get(SHARE_MEDIA_COOKIE)
        if not bucket or not media_secret or not token or not re.fullmatch(r"[a-z0-9]{16,40}", share_id):
            return "", 404
        if not cors():
            return "", 403
        try:
            ticket = current_share_media_ticket(bucket, media_secret, token, share_id)
            if ticket is None:
                return "", 404
            key = ticket["key"]
            metadata = protected_share_metadata(bucket, f"reel/v/{share_id}/k/{key}/meta.json")
            if (not metadata or metadata.get("id") != share_id or metadata.get("locked") is not True
                    or metadata.get("room") != f"{share_id}-{key}" or "kdf" in metadata):
                return "", 404
            now = int(time.time())
            expires_at = protected_share_expiry(metadata, now)
            if expires_at // 1000 <= now:
                return "", 404
            signer = os.getenv("REEL_PROTECTED_SHARE_SIGNER")
            if not signer:
                return "", 503
            grant = mint_protected_share_grant(signer, metadata["room"], now, expires_at)
            return set_share_media_cookie(jsonify(metadata=metadata, grant=grant, grantExpiresAt=expires_at, mediaGateway=True),
                                          media_secret, share_id, key, ticket["salt"], expires_at, now)
        except (InvalidToken, NotFound, PreconditionFailed):
            return "", 404
        except Exception:
            return "", 503

    @app.post("/protected-share/media/<share_id>/authorize")
    def authorize_signed_in_share_viewer(share_id):
        from cryptography.fernet import InvalidToken
        from google.api_core.exceptions import NotFound, PreconditionFailed

        bucket = os.getenv("REEL_PROTECTED_SHARE_BUCKET")
        media_secret = os.getenv("REEL_PROTECTED_SHARE_MEDIA_SECRET")
        token = request.cookies.get(SHARE_MEDIA_COOKIE)
        if not bucket or not media_secret or not token or not re.fullmatch(r"[a-z0-9]{16,40}", share_id):
            return "", 404
        if not cors():
            return "", 403
        uid = verified_share_user(request.headers.get("Authorization", ""))
        try:
            ticket = current_share_media_ticket(bucket, media_secret, token, share_id)
            database = protected_share_firestore()
            if ticket is None or database is None:
                return "", 404
            room = f'{share_id}-{ticket["key"]}'
            if not register_verified_room_viewer(database, share_id, room, uid, ticket["exp"]):
                return "", 404
            return "", 204
        except (InvalidToken, NotFound, PreconditionFailed):
            return "", 404
        except Exception:
            return "", 503

    @app.post("/protected-share/owner-object")
    def protected_owner_object_status():
        bucket = os.getenv("REEL_PROTECTED_SHARE_BUCKET")
        if not bucket:
            return "", 503
        uid = verified_share_user(request.headers.get("Authorization", ""))
        body = request.get_json(silent=True)
        if not isinstance(body, dict) or set(body) != {"id", "key", "file", "nonce"}:
            return "", 400
        share_id, key, file, nonce = (body[name] for name in ("id", "key", "file", "nonce"))
        if (not isinstance(share_id, str) or not re.fullmatch(r"[a-z0-9]{16,40}", share_id)
                or not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{32}", key)
                or not isinstance(file, str) or (file not in SHARE_MEDIA and not re.fullmatch(r"seg[0-9]{5,6}\.m4s", file))
                or (nonce is not None and (not isinstance(nonce, str) or not re.fullmatch(r"[a-f0-9]{32}", nonce)))):
            return "", 400
        try:
            return jsonify(exists=owner_share_object_exists(bucket, share_id, key, file, uid, nonce))
        except BridgeError:
            raise
        except Exception:
            return "", 503

    @app.post("/protected-share/owner-access")
    def protected_owner_object_access():
        bucket = os.getenv("REEL_PROTECTED_SHARE_BUCKET")
        if not bucket:
            return "", 503
        uid = verified_share_user(request.headers.get("Authorization", ""))
        body = request.get_json(silent=True)
        fields = {"id", "key", "file", "nonce"}
        if not isinstance(body, dict) or not fields <= set(body) <= fields | {"expiresAt", "required"}:
            return "", 400
        share_id, key, file, nonce = (body[name] for name in ("id", "key", "file", "nonce"))
        expiry = body.get("expiresAt")
        if (not isinstance(share_id, str) or not re.fullmatch(r"[a-z0-9]{16,40}", share_id)
                or (key is not None and (not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{32}", key)))
                or not isinstance(file, str) or (file not in SHARE_MEDIA and not re.fullmatch(r"seg[0-9]{5,6}\.m4s", file))
                or (nonce is not None and (not isinstance(nonce, str) or not re.fullmatch(r"[a-f0-9]{32}", nonce)))
                or (expiry is not None and (not isinstance(expiry, str) or not re.fullmatch(r"[0-9]{1,15}", expiry)))
                or (key is None and "expiresAt" not in body)
                or ("required" in body and body["required"] is not True)):
            return "", 400
        updates = {"expiresAt": expiry} if "expiresAt" in body else {}
        try:
            update_owner_share_object(bucket, share_id, key, file, uid, nonce, updates, required=body.get("required", False))
            return "", 204
        except BridgeError:
            raise
        except Exception:
            return "", 503

    @app.route("/meetings", methods=["GET", "POST", "OPTIONS"])
    def meetings_index():
        if request.method == "OPTIONS":
            if not cors():
                return jsonify(error="Origin not allowed"), 403
            return "", 204
        claims = authenticated_claims()
        if request.method == "GET":
            key = "index/" + sha(claims["sub"])
            try:
                state, _ = state_store_for_request().load(key)
                meetings = [] if state is None else sort_index(validate_index_state(state))
            except BridgeError:
                raise
            except Exception as exc:
                raise BridgeError("Meeting index is unavailable", 503) from exc
            response = jsonify(meetings=meetings)
            response.headers["Cache-Control"] = "no-store"
            return response
        try:
            payload = validate_index_entry(json.loads(request.get_data(cache=True)))
        except BridgeError:
            raise
        except (ValueError, UnicodeDecodeError, TypeError):
            raise BridgeError("Invalid JSON meeting metadata")
        result = update_index(claims, "upsert", entry=payload)
        response = jsonify(meetings=result)
        response.headers["Cache-Control"] = "no-store"
        return response

    # Separate from participant delivery and public share links. Never accept a
    # user id, path or recipient from the client. Audio is uploaded in bounded
    # requests so long meetings fit the service's HTTP request limit.
    def private_key(claims, meeting_id):
        return "private-meetings/" + sha(claims["sub"]) + "/" + meeting_id

    @app.route("/meetings/<uuid:meeting_id>/private", defaults={"part": None}, methods=["GET", "POST", "OPTIONS"])
    @app.route("/meetings/<uuid:meeting_id>/private/<int:part>", methods=["GET", "POST", "OPTIONS"])
    def private_meeting(meeting_id, part):
        if request.method == "OPTIONS":
            return ("", 204) if cors() else ("", 403)
        claims = authenticated_claims()
        meeting_id = str(meeting_id)
        db = state_store_for_request()
        index, _ = db.load("index/" + sha(claims["sub"]))
        entry = next((row for row in validate_index_state(index) if row["id"] == meeting_id
                      and row.get("recording_source") == "mac"), None) if index else None
        if not entry:
            raise BridgeError("Meeting not found", 404)
        key = private_key(claims, meeting_id)
        saved, generation = db.load(key)
        if part is None:
            if request.method == "GET":
                return jsonify(meeting={**entry, **(saved or {}), "private_copy": True})
            data = request.get_json(silent=True)
            if (not isinstance(data, dict) or set(data) != {"summary", "transcript", "audio_bytes", "audio_version"}
                    or not all(isinstance(data[k], str) for k in ("summary", "transcript", "audio_version"))
                    or type(data["audio_bytes"]) is not int or not 0 <= data["audio_bytes"] <= 512 * 1024 * 1024
                    or not re.fullmatch("[a-f0-9]{64}", data["audio_version"])):
                raise BridgeError("Invalid private meeting")
            same = saved and saved["audio_version"] == data["audio_version"] and saved["audio_bytes"] == data["audio_bytes"]
            data["uploaded"] = saved["uploaded"] if same else 0
            # Retain the high-water mark for deletion after a shorter replacement.
            data["allocated"] = max(data["audio_bytes"], (saved or {}).get("allocated", 0))
            if data != saved:
                db.cas(key, data, generation)
            return jsonify(uploaded=data["uploaded"])
        size = 4 * 1024 * 1024
        if not saved or part * size >= saved["audio_bytes"]:
            raise BridgeError("Audio unavailable", 404)
        chunk_key = key + "/" + str(part)
        chunk, revision = db.load(chunk_key)
        if request.method == "GET":
            if (not chunk or chunk["version"] != saved["audio_version"]
                    or request.args.get("version") != saved["audio_version"]
                    or saved["uploaded"] != saved["audio_bytes"]):
                raise BridgeError("Audio still syncing", 409)
            return Response(base64.b64decode(chunk["data"]), mimetype="audio/mp4")
        raw = request.get_data()
        if (request.args.get("version") != saved["audio_version"]
                or len(raw) != min(size, saved["audio_bytes"] - part * size)):
            raise BridgeError("Refresh the audio upload", 409)
        encoded = {"version": saved["audio_version"], "data": base64.b64encode(raw).decode("ascii")}
        if saved["uploaded"] > part * size and chunk == encoded:
            return jsonify(uploaded=saved["uploaded"])
        if saved["uploaded"] != part * size:
            raise BridgeError("Refresh the audio upload", 409)
        try:
            if chunk != encoded:
                db.cas(chunk_key, encoded, revision)
            saved["uploaded"] += len(raw)
            db.cas(key, saved, generation)
        except Exception as exc:
            # Never advance a stale manifest. A retry reads the committed offset.
            raise BridgeError("Refresh the audio upload", 409) from exc
        return jsonify(uploaded=saved["uploaded"])

    @app.route("/meetings/<meeting_id>", methods=["DELETE", "OPTIONS"])
    def meeting_metadata(meeting_id):
        if request.method == "OPTIONS":
            if not cors():
                return jsonify(error="Origin not allowed"), 403
            return "", 204
        claims = authenticated_claims()
        try:
            canonical_id = str(uuid.UUID(meeting_id))
        except ValueError:
            raise BridgeError("id must be a UUID")
        db = state_store_for_request()
        key = private_key(claims, canonical_id)
        saved, generation = db.load(key)
        if saved:
            for part in range((saved["allocated"] + 4194303) // 4194304):
                db.remove_private(key + "/" + str(part))
            db.remove_private(key, generation)
        result = update_index(claims, "delete", meeting_id=canonical_id)
        response = jsonify(meetings=result)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.route("/notion/preview", methods=["POST", "OPTIONS"])
    @app.route("/notion/deliver", methods=["POST", "OPTIONS"])
    def meeting_route():
        if public_account_access():
            return jsonify(error="Organization delivery is unavailable"), 404
        if request.method == "OPTIONS":
            if not cors():
                return jsonify(error="Origin not allowed"), 403
            return "", 204
        claims = authenticated_claims()
        raw = request.get_data(cache=True)
        if len(raw) > MAX_REQUEST:
            raise BridgeError("Request too large", 413)
        try:
            payload = validate(json.loads(raw))
        except (ValueError, UnicodeDecodeError, TypeError):
            raise BridgeError("Invalid JSON payload")
        if request.path.endswith("preview"):
            return jsonify(name="Private calls", kind="private")

        return jsonify(deliver_notes(claims, payload))

    def deliver_notes(claims, payload):
        payload = validate(payload)
        target = os.getenv("NOTION_DEFAULT_DATA_SOURCE_ID", "")
        token = os.getenv("NOTION_TOKEN", "")
        if not target or not token or store is None and not os.getenv("RECEIPT_BUCKET"):
            raise BridgeError("Delivery service is not configured", 503)
        state_store = store or GCSStateStore(os.environ["RECEIPT_BUCKET"], os.getenv("RECEIPT_PREFIX", ""))
        sink = (sink_factory or NotionSink)(token)
        identity = "reel_" + sha(claims["sub"])[:16] + "_" + payload["id"]
        target_key = sha(identity)
        body_hash = sha(json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False))
        try:
            state, generation = state_store.load(target_key)
            previous_receipt = None
            if state is not None:
                if (not isinstance(state, dict) or not {"target", "body_hash", "status", "attempts"} <= state.keys()
                        or state.get("status") not in {"pending", "delivered", "rejected"}
                        or not isinstance(state.get("target"), str) or not isinstance(state.get("body_hash"), str)
                        or not isinstance(state.get("attempts"), int) or state["attempts"] < 1):
                    raise BridgeError("Stored delivery state is invalid; refusing to create", 503)
                if state["target"] != target:
                    raise BridgeError("Meeting identity is already bound to another destination", 409)
            if state is None or (isinstance(state, dict) and state.get("status") == "rejected"):
                prepared = sink.preflight(payload, target)
                attempts = int(state.get("attempts", 0)) + 1 if state else 1
                state = {"target": target, "body_hash": body_hash, "status": "pending", "attempts": attempts}
                generation = state_store.cas(target_key, state, generation)
                attempted = False
            else:
                prepared = None
                if state.get("body_hash") != body_hash:
                    raise BridgeError("Meeting identity is already bound to different content", 409)
                if state.get("status") == "delivered" and (not isinstance(state.get("page_id"), str)
                        or not state.get("page_id") or not isinstance(state.get("url"), str) or not state.get("url")):
                    raise BridgeError("Stored delivery receipt is invalid; refusing to create", 503)
                attempted = True
                previous_receipt = (state.get("page_id"), state.get("url")) if state.get("status") == "delivered" else None
                state["attempts"] += 1
                generation = state_store.cas(target_key, state, generation)
            receipt = sink.deliver(payload, target, identity, attempted, prepared=prepared)
            if previous_receipt and previous_receipt != (receipt["page_id"], receipt["url"]):
                raise BridgeError("Stored Notion receipt does not match verified page", 409)
            state.update({"status": "delivered", "page_id": receipt["page_id"], "url": receipt["url"]})
            state_store.cas(target_key, state, generation)
            duration = max((segment["end"] for segment in payload["segments"]), default=0)
            transcript_status = "ready" if payload["summary"] or any(s["text"] for s in payload["segments"]) else "none"
            update_index(claims, "upsert", entry={
                "id": payload["id"], "title": payload["title"], "started_at": payload["started_at"],
                "duration_seconds": duration, "transcript_status": transcript_status,
                "notion_url": receipt["url"], "notion_page_id": receipt["page_id"], "notion_verified": True,
            }, state_store_override=state_store)
            return dict(url=receipt["url"], page_id=receipt["page_id"], verified=True)
        except BridgeError:
            raise
        except RejectedDelivery:
            state["status"] = "rejected"
            try:
                state_store.cas(target_key, state, generation)
            except Exception as exc:
                raise BridgeError("Rejected delivery could not be recorded; retry will reconcile first", 503) from exc
            raise BridgeError("Notion rejected delivery; corrected content may be retried", 422)
        except UncertainDelivery:
            raise BridgeError("Delivery outcome is uncertain; retry will reconcile before any create", 503)
        except Exception:  # noqa: BLE001 - includes storage races and readback failures; fail closed
            # Includes GCS CAS races and readback failures. Never retry a create blindly.
            raise BridgeError("Delivery could not be confirmed; retry will reconcile first", 503)
        finally:
            sink.close()

    from speech import install_speech_routes
    install_speech_routes(app, lambda: authenticated_claims(speech=True), cors, speech_transport)

    from calendar_runtime import install_calendar_routes
    install_calendar_routes(app, authenticated_claims, state_store_for_request, deliver_notes)
    return app


app = create_app()
