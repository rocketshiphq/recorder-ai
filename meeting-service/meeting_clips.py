"""Owner-created, physically isolated clips of private calendar recordings."""
import hashlib
import math
import os
import re
import ssl
import subprocess
import tempfile
import threading
import uuid
from datetime import timedelta
from functools import wraps
from pathlib import Path
from urllib.parse import urlsplit

from flask import jsonify, request
from google.api_core.exceptions import GoogleAPICallError, NotFound, PreconditionFailed

from calendar_meetings import CalendarMeetingError

LOCAL_SOURCE_BYTES = 32 * 1024 * 1024
MAX_CLIP_BYTES = 64 * 1024 * 1024
MAX_CLIPS = 50
MAX_SECONDS = 300
# Cloud Run's temporary files count against the instance's memory limit.
_render_slot = threading.BoundedSemaphore(1)


def _interval(data):
    if not isinstance(data, dict) or set(data) != {"start", "end"}:
        raise CalendarMeetingError("Select a clip start and end")
    start, end = data["start"], data["end"]
    if (type(start) not in (int, float) or type(end) not in (int, float)
            or not 0 <= start < end <= 86400):
        raise CalendarMeetingError("Invalid clip range")
    start, end = round(start, 3), round(end, 3)
    if not 0.25 <= round(end - start, 3) <= MAX_SECONDS:
        raise CalendarMeetingError("Select between 0.25 and 300 seconds")
    return start, end


def _recipients(data, current):
    # Mutate a single address so a stale tab cannot restore a revoked grant.
    if not isinstance(data, dict) or set(data) != {"email", "action"} or data["action"] not in ("share", "revoke"):
        raise CalendarMeetingError("Provide a recipient and sharing action")
    email = data["email"]
    if (not isinstance(email, str) or len(email) > 254
            or not re.fullmatch(r"[^@\s<>,;]+@[^@\s<>,;]+\.[^@\s<>,;]+", email.strip())):
        raise CalendarMeetingError("Provide a valid recipient email")
    addresses = set(current)
    (addresses.add if data["action"] == "share" else addresses.discard)(email.strip().lower())
    if len(addresses) > 20:
        raise CalendarMeetingError("A clip can be shared with up to 20 recipients")
    return sorted(addresses)


def signed_media_url(blob, kind):
    """Use the same generation and short expiry for playback and server-side seeking."""
    import google.auth
    from google.auth.transport.requests import Request

    credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
    credentials.refresh(Request())
    url = blob.generate_signed_url(
        version="v4", expiration=timedelta(minutes=5), method="GET", generation=str(blob.generation),
        response_type={"audio": "audio/wav", "video": "video/mp4"}[kind],
        service_account_email=os.environ["INTERNAL_SERVICE_ACCOUNT"], access_token=credentials.token)
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.netloc != "storage.googleapis.com":
        raise CalendarMeetingError("Invalid recording address")
    return url


def _duration(path, options):
    result = subprocess.run(
        ["ffprobe", "-v", "error", *options, "-show_entries", "format=duration",
         "-of", "default=nokey=1:noprint_wrappers=1", str(path)],
        check=True, timeout=15, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return float(result.stdout)


def _render(source, output, start, end):
    if int(source.size) <= 0:
        raise CalendarMeetingError("The recording is empty")
    if not _render_slot.acquire(blocking=False):
        raise CalendarMeetingError("Another clip is being processed. Try again shortly.")
    try:
        with tempfile.TemporaryDirectory(prefix="reel-clip-") as directory:
            rendered = Path(directory) / "clip.mp4"
            video = source.name.endswith("/recording.mp4")
            options = ["-f", "mov" if video else "wav"]
            if int(source.size) <= LOCAL_SOURCE_BYTES:
                original = Path(directory) / "recording"
                source.download_to_filename(str(original), if_generation_match=int(source.generation), timeout=90)
                options.extend(["-protocol_whitelist", "file"])
            else:
                # Long meetings can exceed the instance's scratch space. Let
                # FFmpeg seek directly to the requested section using HTTP ranges.
                original = signed_media_url(source, "video" if video else "audio")
                options.extend(["-protocol_whitelist", "https,tls,tcp", "-seekable", "1",
                                "-tls_verify", "1", "-rw_timeout", "20000000"])
                if ca_file := ssl.get_default_verify_paths().cafile:
                    options.extend(["-ca_file", ca_file])
            duration = _duration(original, options)
            if not math.isfinite(duration) or end > duration + 0.001:
                raise CalendarMeetingError("The selected range exceeds the recording")
            tracks = (["-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast",
                       "-threads", "2", "-pix_fmt", "yuv420p", "-b:v", "1200k", "-maxrate", "1400k",
                       "-bufsize", "2800k"] if video else ["-map", "0:a:0"])
            # Decode through the selected boundaries. Stream copying can include
            # frames before the start and carry over chapters or other tracks.
            subprocess.run(
                ["ffmpeg", "-nostdin", "-v", "error", "-xerror", *options, "-ss", str(start), "-i", str(original),
                 "-t", f"{end - start:.3f}", *tracks, "-c:a", "aac", "-b:a", "96k",
                 "-map_metadata", "-1", "-map_chapters", "-1", "-movflags", "+faststart",
                 "-fs", str(MAX_CLIP_BYTES), str(rendered)],
                check=True, timeout=150, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if isinstance(original, Path):
                original.unlink()
            if (not 0 < rendered.stat().st_size <= MAX_CLIP_BYTES
                    or not abs(_duration(rendered, ["-protocol_whitelist", "file"]) - (end - start)) <= 0.1):
                raise CalendarMeetingError("The selected range could not be clipped")
            output.upload_from_filename(str(rendered), content_type="video/mp4" if video else "audio/mp4",
                                        if_generation_match=0, timeout=90)
            return int(output.generation)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise CalendarMeetingError("The selected range could not be clipped") from exc
    finally:
        _render_slot.release()


def _media(store, clip_id):
    prefix = store.prefix + "/" if store.prefix else ""
    return store.bucket.blob(prefix + "private-clips/" + clip_id + ".mp4")


def _public(clip_id, clip, owner):
    result = {key: clip[key] for key in ("start", "end", "kind")}
    result["id"] = clip_id
    if owner:
        result["recipients"] = clip["recipients"]
    return result


def _source_id(source):
    return [source.name, int(source.generation)]


def _storage_errors(handler):
    @wraps(handler)
    def guarded(*args, **kwargs):
        try:
            return handler(*args, **kwargs)
        except NotFound:
            return jsonify(error="Clip unavailable"), 404
        except PreconditionFailed:
            return jsonify(error="Clips changed. Try again."), 409
        except GoogleAPICallError:
            return jsonify(error="Clip storage is temporarily unavailable"), 503
    return guarded


def install_clip_routes(app, calendar_claims, store_for_request, cors, resolve_source):
    def missing():
        return jsonify(error="Clip unavailable"), 404

    @app.route("/calendar/meetings/<event_id>/clips", methods=["GET", "POST", "OPTIONS"])
    @_storage_errors
    def meeting_clips(event_id):
        if request.method == "OPTIONS":
            return ("", 204) if cors() else ("", 403)
        claims = calendar_claims()
        owner = {"sub": claims["sub"], "email": claims["email"].lower(), "email_verified": True}
        if request.method == "POST":
            start, end = _interval(request.get_json(silent=True))
        source = resolve_source(claims, event_id)
        # The opaque scope lets recipients find the meeting's single CAS record
        # without exposing a user ID, event identifier or storage path.
        scope = hashlib.sha256((owner["sub"] + "\0" + event_id).encode()).hexdigest()[:32]
        key = "meeting-clips/" + scope
        store = store_for_request()
        state, generation = store.load(key)
        if state is None:
            state = {"owner": owner, "event": event_id, "clips": {}}
        if state["owner"] != owner or state["event"] != event_id:
            return missing()
        clips = state["clips"]
        if request.method in {"GET", "HEAD"}:
            return jsonify(clips=[_public(cid, clip, True) for cid, clip in clips.items()
                                  if clip["source"] == _source_id(source) and not clip.get("deleted")])
        if len(clips) >= MAX_CLIPS:
            return jsonify(error="Delete a clip before creating another"), 409
        clip_id = scope + uuid.uuid4().hex
        output = _media(store, clip_id)
        revision = _render(source, output, start, end)
        clip = {"start": start, "end": end, "kind": "video" if source.name.endswith("/recording.mp4") else "audio",
                "source": _source_id(source), "generation": revision, "recipients": []}
        clips[clip_id] = clip
        try:
            store.cas(key, state, generation)
        except PreconditionFailed:
            output.delete(if_generation_match=revision, timeout=30)
            raise
        return jsonify(clip=_public(clip_id, clip, True)), 201

    @app.route("/clips/<clip_id>", methods=["GET", "DELETE", "OPTIONS"])
    @app.route("/clips/<clip_id>/share", methods=["POST", "OPTIONS"])
    @app.route("/clips/<clip_id>/media", methods=["GET", "OPTIONS"])
    @_storage_errors
    def private_clip(clip_id):
        if request.method == "OPTIONS":
            return ("", 204) if cors() else ("", 403)
        claims = calendar_claims()
        if not re.fullmatch("[0-9a-f]{64}", clip_id):
            return missing()
        store = store_for_request()
        key = "meeting-clips/" + clip_id[:32]
        state, generation = store.load(key)
        clip = state and state["clips"].get(clip_id)
        if not clip:
            return missing()
        owner = state["owner"]
        email = claims["email"].lower()
        is_owner = owner["sub"] == claims["sub"] and owner["email"] == email
        if request.method == "DELETE" and is_owner:
            # Revoke access first, retaining the generation for a retry if
            # storage deletion fails.
            clip.update(deleted=True, recipients=[])
            generation = store.cas(key, state, generation)
            try:
                _media(store, clip_id).delete(if_generation_match=clip["generation"], timeout=30)
            except NotFound:
                pass
            del state["clips"][clip_id]
            store.cas(key, state, generation)
            return "", 204
        if clip.get("deleted") or (not is_owner and (request.method not in {"GET", "HEAD"} or email not in clip["recipients"])):
            return missing()
        try:
            source = resolve_source(owner, state["event"])
        except (CalendarMeetingError, NotFound):
            return missing()
        if _source_id(source) != clip["source"]:
            return missing()
        if request.method == "POST":
            clip["recipients"] = _recipients(request.get_json(silent=True), clip["recipients"])
            store.cas(key, state, generation)
        if request.url_rule.rule.endswith("/media"):
            from app import protected_media_response
            blob = _media(store, clip_id)
            blob.reload(if_generation_match=clip["generation"], timeout=30)
            return protected_media_response(blob, "clip.mp4", clip["kind"] + "/mp4", "", "")
        return jsonify(clip=_public(clip_id, clip, is_owner))
