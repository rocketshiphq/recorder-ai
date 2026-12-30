"""Private meeting playback. A link locates a recording, never grants access."""

from collections import Counter
import hashlib
import json
import os
import re
import uuid

from flask import abort, jsonify, request
from google.cloud import storage
from google.api_core.exceptions import NotFound, PreconditionFailed

from speaker_alignment import MAX_TRANSCRIPT_CHARS, _valid_display_field
from speech import acknowledgement_only, summarize_text
from calendar_meetings import CalendarMeetingError, CalendarMeetings, same_account


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def check_record(record, event_id, claims):
    if not record or not same_account(record.get("owner_id"), claims):
        abort(404)
    execution = record.get("execution_id")
    prefix = f"reel-meetings/bot/{digest(record['owner_id'])}/{execution}/"
    if (
        not execution
        or record.get("event_id") != event_id
        or not os.getenv("BOT_BUCKET")
        or record.get("output_bucket") != os.environ["BOT_BUCKET"]
        or record.get("output_prefix") != prefix
        or record.get("owner_email") != claims["email"].lower()
    ):
        abort(404)
    return record


def available(record, kind):
    name = "recording.mp4" if kind == "video" else "system-audio.wav"
    return bool(record.get("artifacts", {}).get(name) and record.get(kind + "_generation"))


def media(record, kind):
    if kind not in ("video", "audio") or not available(record, kind):
        abort(404)
    filename = "recording.mp4" if kind == "video" else "system-audio.wav"
    blob = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + filename)
    try:
        blob.reload(timeout=10)
    except NotFound:
        abort(404)
    if str(blob.generation) != str(record[kind + "_generation"]):
        abort(404)
    return blob


def transcript(record):
    blob = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + "transcript.json")
    try:
        raw = blob.download_as_bytes(start=0, end=8 * 1024 * 1024, timeout=15)
        data = json.loads(raw)
    except (NotFound, ValueError):
        return [], None, None
    # Keep platform identifiers and attribution evidence on the server.
    segments = [row for row in data.get("segments", []) if isinstance(row, dict)]
    for segment, starts in zip(segments, data.get("word_starts", [])):
        words = segment.get("text", "").split()
        if starts and len(starts) == len(words):
            segment["words"] = [
                {"text": word, "start": start, "end": end}
                for word, start, end in zip(words, starts, starts[1:] + [segment["end"]])
            ]
    return segments, data.get("silences"), hashlib.sha256(raw).hexdigest()


def speaker_group(turn):
    # Use the captured identity, never a corrected name. Unnamed turns with
    # no observed identifier cannot be grouped together.
    if turn.get("speaker_id"):
        return ("id", turn["speaker_id"])
    if turn.get("speaker_name"):
        return ("name", turn["speaker_name"])
    return None


def correct_turn(segments, edits, data):
    index = data.get("index")
    if (type(index) is not int or not 0 <= index < len(segments)
            or set(data) - {"action", "revision", "index", "text", "speaker_name", "all_turns"}
            or not ({"text", "speaker_name"} & data.keys())
            or type(data.get("all_turns", False)) is not bool):
        abort(400)
    group = speaker_group(segments[index])
    if data.get("all_turns") and (not group or "speaker_name" not in data):
        abort(400)
    for field in ("text", "speaker_name"):
        if field not in data:
            continue
        value = data[field]
        if not isinstance(value, str):
            abort(400)
        value = value.strip()
        if field == "text":
            if not value or len(value) > 50000 or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff]", value):
                abort(400)
        elif value and not _valid_display_field(value, 120):
            abort(400)
        for i, turn in enumerate(segments):
            if i != index and not (field == "speaker_name" and data.get("all_turns") and speaker_group(turn) == group):
                continue
            change = edits.setdefault(str(i), {})
            if value == turn.get(field, ""):
                change.pop(field, None)
            else:
                change[field] = value
            if not change:
                del edits[str(i)]
    if sum(len(edits.get(str(i), {}).get("text", row["text"])) + 1 for i, row in enumerate(segments)) > MAX_TRANSCRIPT_CHARS + 1:
        abort(413)


def private_recap(record, segments, edits):
    turns = []
    for i, segment in enumerate(segments):
        change = edits.get(str(i))
        if not change:
            turns.append(segment)
            continue
        # An edit supersedes the captured attribution for this whole turn.
        # Never present it as an observed platform match to the summarizer.
        turns.append(dict(start=segment["start"], end=segment["end"],
                          text=change.get("text", segment["text"]),
                          words=segment.get("words") if "text" not in change else None,
                          private_label=change.get("speaker_name", segment.get("speaker_name", ""))))
    text = " ".join(turn["text"] for turn in turns)
    if acknowledgement_only(text):
        abort(422)
    notes = summarize_text(text, record.get("title", "")[:200], record.get("attendees", []),
                           attendee_names=record.get("processing_attendee_names", record.get("attendee_names")),
                           speaker_turns=turns, original_turns=segments)
    if not notes["has_meeting_content"]:
        abort(422)
    return {"summary": notes["summary"], "action_items": linked_actions(notes, turns)}


def linked_actions(notes, turns):
    # Unmatched, cross-turn or ambiguous quotes cannot support a seek link.
    lines = [" ".join(turn["text"].split()) for turn in turns]
    transcript_text = " ".join(lines)
    links = []
    for item, quote in zip(notes.get("action_items", []), notes.get("action_evidence", [])):
        if not quote or transcript_text.count(quote) != 1:
            continue
        for line, turn in zip(lines, turns):
            offset = line.find(quote)
            if offset < 0:
                continue
            words = turn.get("words")
            start = words[line[:offset].count(" ")]["start"] if words else turn["start"]
            links.append(dict(task=item["task"], evidence=quote, start=start, exact=bool(words)))
            break
    return links


def original_actions(record, segments):
    if not record.get("artifacts", {}).get("summary.json"):
        return []
    blob = storage.Client().bucket(record["output_bucket"]).blob(record["output_prefix"] + "processing/summary.json")
    try:
        notes = json.loads(blob.download_as_bytes(start=0, end=1024 * 1024, timeout=10))
    except (NotFound, ValueError):
        return []
    return linked_actions(notes, segments)


def mutate(state, data, email, uid, owner):
    action = data.get("action")
    if action in ("share", "revoke"):
        if not owner:
            abort(403)
        target = data.get("email")
        if (
            not isinstance(target, str)
            or len(target) > 254
            or not re.fullmatch(r"[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+", target.strip())
        ):
            abort(400)
        target = target.strip().lower()
        if target == email:
            abort(400)
        shares = set(state.get("shares", []))
        (shares.add if action == "share" else shares.discard)(target)
        if len(shares) > 100:
            abort(409)
        state["shares"] = sorted(shares)
        return
    if action not in ("comment", "bookmark", "delete_comment", "delete_bookmark"):
        abort(400)
    private = action.endswith("bookmark")
    rows = state.setdefault("bookmarks" if private else "comments", [])
    if action.startswith("delete_"):
        for i, row in enumerate(rows):
            if row["id"] == data.get("id") and (row["author"] == uid or (owner and not private)):
                del rows[i]
                return
        abort(404)
    at = data.get("at_ms")
    text = data.get("text", "")
    if (
        type(at) is not int
        or not 0 <= at <= 86400000
        or not isinstance(text, str)
        or len(text) > 1000
        or (not private and not text.strip())
    ):
        abort(400)
    if len(rows) >= 500:
        abort(409)
    rows.append(dict(id=uuid.uuid4().hex, at_ms=at, text=text.strip(), author=uid, by=email))


def install_playback_routes(
    app,
    claims_for_request,
    store_for_request,
    owner_state,
    event_execution,
    note_id_for,
    video_approved,
    cors,
):
    def owned(claims, event_id):
        try:
            return check_record(event_execution(claims, event_id), event_id, claims)
        except CalendarMeetingError:
            abort(404)

    def resolve_source(claims, event_id):
        state, _ = owner_state(claims)
        CalendarMeetings._verify_binding(state or {}, claims)
        record = owned(claims, event_id)
        return media(record, "video" if available(record, "video") else "audio")

    from meeting_clips import install_clip_routes

    install_clip_routes(app, claims_for_request, store_for_request, cors, resolve_source)

    def shared(claims, share_id):
        if not re.fullmatch("[a-f0-9]{64}", share_id):
            abort(404)
        state, _ = store_for_request().load("playback/" + share_id)
        if not state or claims["email"].lower() not in state.get("shares", []):
            abort(404)
        owner = {"email": state["owner_email"], "sub": state["owner_id"], "email_verified": True}
        calendar, _ = owner_state(owner)
        CalendarMeetings._verify_binding(calendar or {}, owner)
        record = owned(owner, state["event_id"])
        if record["execution_id"] != state["execution_id"]:
            abort(404)
        return record

    def private_edits(claims, record, identifier, segments, source, data):
        from app import allowed_claims, is_internal_email, organization_domain, public_account_access

        store = store_for_request()
        key = "playback-edits/" + identifier + "/" + digest(claims["sub"])
        draft, generation = store.load(key)
        if not draft or draft.get("source") != source:
            draft = {"source": source, "edits": {}}
        can_regenerate = allowed_claims(claims, speech=True) or (
            not public_account_access()
            and os.getenv("REEL_PRIVATE_RECAP_ALLOWED_DOMAIN") == organization_domain()
            and is_internal_email(claims['email']))

        def revision():
            return digest(f"{key}/{source}/{generation}")

        if data:
            if not segments or data.get("revision") != revision():
                abort(409)
            action = data["action"]
            if action == "correct_turn":
                correct_turn(segments, draft["edits"], data)
                draft.pop("recap", None)
            elif set(data) != {"action", "revision"}:
                abort(400)
            elif action == "reset_transcript":
                draft = {"source": source, "edits": {}}
            elif action == "regenerate_recap":
                if not can_regenerate:
                    abort(403)
                draft["recap"] = private_recap(record, segments, draft["edits"])
                # The provider call can outlive a calendar binding or capture.
                store.load_fresh("calendar/" + digest(record["owner_email"]))
                store.load_fresh("executions/" + record["execution_id"])
                current = owned(claims_for_request(), record["event_id"])
                if current["execution_id"] != record["execution_id"] or transcript(current)[2] != source:
                    abort(409)
            try:
                generation = store.cas(key, draft, generation)
            except PreconditionFailed:
                abort(409)
        return dict(revision=revision(), edits=draft["edits"], private_recap=draft.get("recap"),
                    can_regenerate=can_regenerate)

    def respond(claims, record, owner):
        video, audio = available(record, "video"), available(record, "audio")
        if not video and not audio:
            abort(404)
        store = store_for_request()
        email, uid = claims["email"].lower(), digest(claims["sub"])
        identifier = digest(json.dumps([record["owner_id"], record["event_id"], record["execution_id"]]))
        key = "playback/" + identifier
        state, generation = store.load(key)
        if not state:
            state = {k: record[k] for k in ("owner_id", "owner_email", "event_id", "execution_id")}
        if not owner and email not in state.get("shares", []):
            abort(404)
        private_key = "playback-bookmarks/" + identifier + "/" + uid
        personal, personal_gen = store.load(private_key)
        personal = personal or {}
        edit = None
        if request.method == "POST":
            data = request.get_json(silent=True)
            if not isinstance(data, dict):
                abort(400)
            if data.get("action") in ("correct_turn", "reset_transcript", "regenerate_recap"):
                if not owner:
                    abort(403)
                edit = data
        if request.method == "POST" and not edit:
            private = data.get("action") in ("bookmark", "delete_bookmark")
            mutate(personal if private else state, data, email, uid, owner)
            try:
                if private:
                    store.cas(private_key, personal, personal_gen)
                else:
                    store.cas(key, state, generation)
            except PreconditionFailed:
                abort(409)
        segments, silences, source = transcript(record)
        fields = ("start", "end", "text", "speaker_name", "words")
        if owner:
            fields += ("caption_alternative",)
        visible = [{k: row[k] for k in fields if k in row} for row in segments]
        comments = [
            {**{k: r[k] for k in ("id", "at_ms", "text", "by")}, "can_delete": owner or r["author"] == uid}
            for r in state.get("comments", [])
        ]
        result = dict(
            event_id=record["event_id"],
            title=record.get("title", ""),
            can_share=owner,
            video_available=video,
            audio_available=audio,
            segments=visible,
            comments=comments,
            bookmarks=[{k: r[k] for k in ("id", "at_ms", "text")} for r in personal.get("bookmarks", [])],
        )
        if silences is not None:
            result["silences"] = silences
        if owner:
            result.update(share_id=identifier, shares=state.get("shares", []))
            if segments or edit:
                counts = Counter(map(speaker_group, segments))
                for turn, row in zip(segments, visible):
                    group = speaker_group(turn)
                    if group and counts[group] > 1:
                        row["speaker_turn_count"] = counts[group]
                result.update(private_edits(claims, record, identifier, segments, source, edit))
                result["original_actions"] = original_actions(record, segments)
        return jsonify(playback=result)

    @app.route("/calendar/meetings/<event_id>/playback", methods=["GET", "POST", "OPTIONS"])
    def owner_playback(event_id):
        if request.method == "OPTIONS":
            return "", 204
        claims = claims_for_request()
        return respond(claims, owned(claims, event_id), True)

    @app.route("/calendar/notes/<note_id>/playback", methods=["GET", "OPTIONS"])
    def note_playback(note_id):
        if request.method == "OPTIONS":
            return "", 204
        claims = claims_for_request()
        state, _ = owner_state(claims)
        for event_id, event in (state or {}).get("events", {}).items():
            if event.get("execution_id") and note_id_for(event, {}) == note_id:
                return respond(claims, owned(claims, event_id), True)
        abort(404)

    @app.route("/calendar/shared/<share_id>/playback", methods=["GET", "POST", "OPTIONS"])
    def shared_playback(share_id):
        if request.method == "OPTIONS":
            return "", 204
        claims = claims_for_request()
        return respond(claims, shared(claims, share_id), False)

    @app.route("/calendar/shared/<share_id>/artifacts/<kind>", methods=["GET", "OPTIONS"])
    def shared_artifact(share_id, kind):
        if request.method == "OPTIONS":
            return "", 204
        from meeting_clips import signed_media_url

        blob = media(shared(claims_for_request(), share_id), kind)
        url = signed_media_url(blob, kind)
        return jsonify(url=url, expires_in=300)

    @app.route("/calendar/meetings/<event_id>/video-preference", methods=["POST", "OPTIONS"])
    def video_preference(event_id):
        if request.method == "OPTIONS":
            return "", 204
        claims = claims_for_request()
        email = claims["email"].lower()
        state, gen = owner_state(claims)
        event = (state or {}).get("events", {}).get(event_id)
        data = request.get_json(silent=True)
        if not isinstance(data, dict) or type(data.get("enabled")) is not bool:
            abort(400)
        if (
            not event
            or event.get("status") != "scheduled"
            or event.get("attempted")
            or event.get("execution_id")
        ):
            abort(409)
        if not video_approved(email, state["config"], {**event, "video_disabled": False}):
            abort(403)
        event["video_disabled"] = not data["enabled"]
        try:
            store_for_request().cas("calendar/" + digest(email), state, gen)
        except PreconditionFailed:
            abort(409)
        return jsonify(enabled=data["enabled"])
