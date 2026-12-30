import io
import shutil
import subprocess
import wave
from datetime import timedelta
from pathlib import Path
from unittest.mock import Mock

import pytest
from flask import Flask, request as flask_request
from google.api_core.exceptions import NotFound, PreconditionFailed

import meeting_clips
from app import create_app
from calendar_meetings import CalendarMeetingError
from meeting_playback import digest
from test_app import FakeStore

OWNER = {"Authorization": "owner"}
VIEWER = {"Authorization": "viewer"}
MEETING = "/calendar/meetings/event/clips"


@pytest.fixture
def clips(tmp_path):
    store = FakeStore()
    store.prefix = "private"
    files = {}
    source = tmp_path / "system-audio.wav"
    source.write_bytes(b"synthetic source")

    class Blob:
        generation = 7
        metageneration = 1

        def __init__(self, name):
            self.name = name

        def upload_from_filename(self, file, *, if_generation_match, **kwargs):
            assert if_generation_match == 0 and self.name not in files
            files[self.name] = Path(file).read_bytes()

        def reload(self, *, if_generation_match, **kwargs):
            if self.name not in files:
                raise NotFound("Missing media")
            if if_generation_match != self.generation:
                raise PreconditionFailed("Changed media")
            self.size = len(files[self.name])

        def open(self, mode, **kwargs):
            assert mode == "rb" and kwargs["if_generation_match"] == self.generation
            return io.BytesIO(files[self.name])

        def delete(self, *, if_generation_match, **kwargs):
            assert if_generation_match == self.generation
            files.pop(self.name)

    store.bucket = type("Bucket", (), {"blob": staticmethod(Blob)})()
    original = Blob("source/system-audio.wav")
    original.size = source.stat().st_size

    def resolve_source(claims, event):
        if event != "event" or claims["sub"] != "owner" or not source.exists():
            raise CalendarMeetingError("No recording")
        return original

    def claims():
        uid = flask_request.headers.get("Authorization")
        if not uid:
            raise CalendarMeetingError("Sign in")
        return {"sub": uid, "email": uid + "@example.org", "email_verified": True}

    app = Flask(__name__)
    app.testing = True
    app.register_error_handler(CalendarMeetingError, lambda exc: (str(exc), exc.status))
    meeting_clips.install_clip_routes(app, claims, lambda: store, lambda: True, resolve_source)
    return app.test_client(), store, files, original, source


@pytest.fixture
def mock_clips(clips, monkeypatch):
    def render(blob, output, start, end):
        assert blob is clips[3]
        output.upload_from_filename(clips[4], if_generation_match=0)
        return output.generation

    monkeypatch.setattr(meeting_clips, "_render", render)
    return clips


def test_clip_access_and_revocation(mock_clips):
    client, _, files, _, _ = mock_clips
    created = client.post(MEETING, json={"start": 2, "end": 12}, headers=OWNER)
    assert created.status_code == 201
    clip = created.json["clip"]
    assert clip["recipients"] == [] and clip["kind"] == "audio"
    assert client.get(MEETING, headers=OWNER).json == {"clips": [clip]}
    assert client.get(MEETING, headers=VIEWER).status_code == 400
    path = "/clips/" + clip["id"]
    assert client.get(path).status_code == 400
    assert client.get(path + "/media", headers=VIEWER).status_code == 404
    share = {"action":"share","email":"Viewer@example.org"}
    assert client.post(path + "/share", headers=VIEWER, json=share).status_code == 404
    assert client.post(path + "/share", headers=OWNER, json=share).json["clip"]["recipients"] == ["viewer@example.org"]
    assert client.get(path, headers=VIEWER).json["clip"] == {k: v for k, v in clip.items() if k != "recipients"}
    assert client.delete(path, headers=VIEWER).status_code == 404
    assert client.get(path, headers={"Authorization": "other"}).status_code == 404
    assert client.head(path + "/media", headers=VIEWER).content_length == len(b"synthetic source")
    media = client.get(path + "/media", headers={**VIEWER, "Range": "bytes=2-5"})
    assert media.status_code == 206 and media.data == b"nthe" and media.mimetype == "audio/mp4"
    assert client.post(path + "/share", json={"action":"revoke","email":"viewer@example.org"}, headers=OWNER).status_code == 200
    assert client.get(path + "/media", headers=VIEWER).status_code == 404
    assert client.post(path + "/share", json={"recipients": ["viewer@example.org", "new@example.org"]}, headers=OWNER).status_code == 400
    assert client.post(path + "/share", json={"action":"share","email":"new@example.org"}, headers=OWNER).json["clip"]["recipients"] == ["new@example.org"]
    assert client.get(path + "/media", headers=VIEWER).status_code == 404
    assert client.delete(path, headers=OWNER).status_code == 204
    assert not files and client.get(MEETING, headers=OWNER).json == {"clips": []}


def test_clip_source_change_and_deletion(mock_clips):
    client, _, files, source, file = mock_clips
    clip = client.post(MEETING, json={"start": 0, "end": 2}, headers=OWNER).json["clip"]
    path = "/clips/" + clip["id"]
    client.post(path + "/share", json={"action":"share","email":"viewer@example.org"}, headers=OWNER)
    source.generation += 1
    assert client.get(path + "/media", headers=VIEWER).status_code == 404
    assert client.get(MEETING, headers=OWNER).json == {"clips": []}
    source.generation -= 1
    file.unlink()
    assert client.get(path, headers=VIEWER).status_code == 404
    assert client.delete(path, headers=OWNER).status_code == 204
    assert not files


@pytest.mark.parametrize("data", [
    {"start": -1, "end": 2}, {"start": 4, "end": 4}, {"start": False, "end": 1},
    {"start": 0, "end": 301}, {"start": 1, "end": 1.01}, {"start": "1", "end": 2},
    {"start": 1, "end": 2, "source": "other"}, {"start": 0, "end": float("inf")},
])
def test_invalid_ranges_do_not_create_media(clips, data):
    client, _, files, _, _ = clips
    assert client.post(MEETING, headers=OWNER, json=data).status_code == 400
    assert not files


def test_concurrent_write_does_not_leave_a_clip(mock_clips, monkeypatch):
    client, store, files, _, _ = mock_clips

    def conflict(*args):
        raise PreconditionFailed("Another change")

    monkeypatch.setattr(store, "cas", conflict)
    assert client.post(MEETING, headers=OWNER, json={"start": 1, "end": 2}).status_code == 409
    assert not files


def test_calendar_clip_routes_enforce_owner_and_verified_recipient(mock_clips, monkeypatch):
    from google.cloud import storage

    _, store, _, source, _ = mock_clips
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "demo-reel")
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "owner@example.org,viewer@example.org")
    monkeypatch.setenv("BOT_BUCKET", "private-test-bucket")
    prefix = f"reel-meetings/bot/{digest('owner')}/saved/"
    source.name = prefix + "system-audio.wav"
    source.reload = Mock()
    bucket = Mock()
    bucket.blob.return_value = source
    monkeypatch.setattr(storage, "Client", lambda: Mock(bucket=Mock(return_value=bucket)))
    store.cas("calendar/" + digest("owner@example.org"), {
        "identity": {"owner_uid": "owner"}, "events": {"event": {"execution_id": "saved"}}}, 0)
    store.cas("executions/saved", {
        "execution_id": "saved", "event_id": "event", "owner_id": "owner", "owner_email": "owner@example.org",
        "output_bucket": "private-test-bucket", "output_prefix": prefix, "status": "completed",
        "audio_generation": 7, "artifacts": {"system-audio.wav": True}}, 0)

    def verify(token):
        email = "viewer@example.org" if token == "unverified" else token + "@example.org"
        return {"sub": token, "email": email, "email_verified": token != "unverified",
                "iss": "https://securetoken.google.com/demo-reel", "aud": "demo-reel"}

    client = create_app(auth_verifier=verify, store=store).test_client()
    owner = {"Authorization": "Bearer owner"}
    viewer = {"Authorization": "Bearer viewer"}
    assert client.post(MEETING, headers=viewer, json={"start": 1, "end": 2}).status_code == 404
    created = client.post(MEETING, headers=owner, json={"start": 1, "end": 2})
    assert created.status_code == 201 and created.headers["Cache-Control"] == "no-store"
    path = "/clips/" + created.json["clip"]["id"]
    assert client.get(path).status_code == 401
    assert client.post(path + "/share", headers=owner, json={"action":"share","email":"viewer@example.org"}).status_code == 200
    media = client.get(path + "/media", headers=viewer)
    assert media.status_code == 200 and media.headers["Cache-Control"] == "no-store"
    assert client.get(path, headers={"Authorization": "Bearer unverified"}).status_code == 403
    assert client.get(MEETING, headers=viewer).status_code == 404
    source.generation += 1
    assert client.get(path, headers=viewer).status_code == 404


def test_long_source_input_uses_pinned_signed_url(clips, monkeypatch):
    import google.auth

    client, _, files, source, _ = clips
    monkeypatch.setenv("INTERNAL_SERVICE_ACCOUNT", "service@example.org")
    monkeypatch.setattr(google.auth, "default", lambda **kwargs: (Mock(token="token"), None))
    source.size = 900 * 1024 * 1024
    source.generate_signed_url = Mock(return_value="https://storage.googleapis.com/test/recording.mp4?signature=test")
    source.name = "source/recording.mp4"

    def run(args, **kwargs):
        if args[0] == "ffprobe":
            return Mock(stdout=b"1" if args[-1].endswith("clip.mp4") else b"10800")
        assert args[args.index("-i") + 1] == source.generate_signed_url.return_value
        assert args[args.index("-protocol_whitelist") + 1] == "https,tls,tcp"
        assert args[args.index("-tls_verify") + 1] == "1"
        assert args[args.index("-ss") + 1] == "9000"
        Path(args[-1]).write_bytes(b"synthetic clip")

    monkeypatch.setattr(subprocess, "run", run)
    response = client.post(MEETING, headers=OWNER, json={"start": 9000, "end": 9001})
    assert response.status_code == 201 and files
    signed = source.generate_signed_url.call_args.kwargs
    assert signed["generation"] == "7" and signed["expiration"] == timedelta(minutes=5)
    assert "signature" not in response.get_data(as_text=True)


@pytest.mark.skipif(not shutil.which("ffmpeg") or not shutil.which("ffprobe"), reason="Production media tools required")
@pytest.mark.parametrize("video", [False, True])
def test_render_contains_only_selected_interval(clips, tmp_path, video):
    # Three distinct seconds of synthetic media. The first and last seconds
    # contain a tone and red frames. Only the silent green second may survive.
    client, _, files, source, file = clips
    with wave.open(str(file), "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", ""))
        tone = (b"\xff\x3f" * 16 + b"\x00\xc0" * 16) * 500
        wav.writeframes(tone + b"\x00\x00" * 16000 + tone)
    if video:
        source.name = "source/recording.mp4"
        mp4 = tmp_path / "original.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x64:d=3:r=10",
                        "-i", str(file), "-vf", "drawbox=c=green:t=fill:enable='gte(t,1)*lt(t,2)'",
                        "-c:v", "libx264", "-c:a", "aac", str(mp4)], check=True)
        file = mp4
    source.size = file.stat().st_size

    def download(destination, *, if_generation_match, **kwargs):
        assert if_generation_match == source.generation
        shutil.copyfile(file, destination)

    source.download_to_filename = download
    assert client.post(MEETING, headers=OWNER, json={"start": 1, "end": 4}).status_code == 400
    response = client.post(MEETING, headers=OWNER, json={"start": 1.1, "end": 1.9})
    assert response.status_code == 201
    assert response.json["clip"]["kind"] == ("video" if video else "audio")
    output = tmp_path / "extracted.mp4"
    output.write_bytes(next(iter(files.values())))
    audio = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(output), "-f", "s16le", "-"])
    assert 24000 <= len(audio) <= 28000 and not any(audio)
    if video:
        frames = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(output), "-pix_fmt", "rgb24",
                                          "-f", "rawvideo", "-"])
        assert frames and max(frames[::3]) < 10 and min(frames[1::3]) > 100
