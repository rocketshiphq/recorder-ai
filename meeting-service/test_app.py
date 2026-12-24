import json
from pathlib import Path
import uuid
from types import SimpleNamespace

import pytest
from google.api_core.exceptions import NotFound, PreconditionFailed

from app import BridgeError, GCSStateStore, NotionError, RejectedDelivery, create_app, verify_firebase


@pytest.mark.parametrize(("racing_error", "replacement_generation"), [
    (NotFound, 8),
    (PreconditionFailed, 8),
    (NotFound, None),
])
def test_gcs_load_reloads_a_fresh_blob_if_the_media_generation_changes(racing_error, replacement_generation):
    class Blob:
        generation = None

        def __init__(self, generation):
            self.version = generation

        def reload(self, **options):
            assert self.generation is None
            if self.version is None:
                raise NotFound("Object deleted")
            self.generation = self.version

        def download_as_bytes(self, *, if_generation_match, **options):
            assert if_generation_match == self.version
            if self.version == 7:
                raise racing_error("Generation replaced")
            return b'{"current": true}'

    pending = iter([Blob(7), Blob(replacement_generation)])
    store = object.__new__(GCSStateStore)
    store.prefix = "unit"
    store.bucket = SimpleNamespace(blob=lambda name: next(pending))

    expected = (None, 0) if replacement_generation is None else ({"current": True}, 8)
    assert store.load("calendar/fixture") == expected
    assert next(pending, None) is None


@pytest.mark.parametrize(("clock", "expected_options"), [
    (None, [{}, {}, {}, {}]),
    ([0, .75, 1.25, 2], [{"timeout": 1, "retry": None}, {"timeout": .75, "retry": None}]),
])
def test_gcs_load_bounds_generation_retries_and_keeps_existing_sweep_budget(monkeypatch, clock, expected_options):
    import app

    calls = []

    class StaleBlob:
        generation = 7

        def reload(self, **options):
            calls.append(options)

        def download_as_bytes(self, *, if_generation_match, **options):
            calls.append(options)
            raise NotFound("Generation replaced")

    store = object.__new__(GCSStateStore)
    store.prefix = ""
    store.bucket = SimpleNamespace(blob=lambda name: StaleBlob())
    if clock is not None:
        values = iter(clock)
        monkeypatch.setattr(app, "time", SimpleNamespace(monotonic=lambda: next(values)))

    with pytest.raises(BridgeError) as error:
        store.load("calendar/fixture", timeout=1 if clock else None)
    assert error.value.status == 503
    assert calls == expected_options


def test_gcs_cas_returns_its_uploaded_generation_without_unpinned_read():
    class Blob:
        generation = None

        def upload_from_string(self, contents, **kwargs):
            assert json.loads(contents) == {"after": "next"}
            assert kwargs == {"if_generation_match": 5, "content_type": "application/json",
                              "timeout": 2, "retry": None}
            self.generation = "9"

        def reload(self, **kwargs):
            pytest.fail("A concurrent replacement could cause reload to return a different generation")

    store = object.__new__(GCSStateStore)
    store._blob = lambda _key: Blob()
    assert store.cas("calendar-sweep/cursor", {"after": "next"}, 5, timeout=2) == 9


@pytest.fixture(autouse=True)
def organization_config(monkeypatch):
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "demo-reel")
    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", "https://demo-reel-web.web.app,"
                       "https://demo-reel-web.firebaseapp.com,https://library.northwind.example")


class FakeStore:
    def remove_private(self, key, generation=None):
        self.data.pop(key, None)

    def __init__(self):
        self.data = {}

    def for_sweep(self):
        return self

    def load(self, key, **kwargs):
        value = self.data.get(key)
        return (None, 0) if value is None else (json.loads(json.dumps(value[0])), value[1])

    def cas(self, key, state, generation, **kwargs):
        current = self.data.get(key)
        actual = current[1] if current else 0
        if actual != generation:
            raise RuntimeError("generation precondition failed")
        new_generation = generation + 1
        self.data[key] = (json.loads(json.dumps(state)), new_generation)
        return new_generation


def test_success_does_not_debit_a_newer_recording_budget_window():
    from app import release_successful_share_attempt, reserve_share_attempt

    store = FakeStore()
    path = "share-unlock/recording/synthetic"
    allowed, old_window = reserve_share_attempt(store, path, now=1, limit=2, window=60)
    assert allowed == 0
    allowed, current_window = reserve_share_attempt(store, path, now=61, limit=2, window=60)
    assert allowed == 0
    release_successful_share_attempt(store, path, old_window)
    assert store.load(path)[0] == {"ends_at": current_window, "count": 1}
    release_successful_share_attempt(store, path, current_window)
    assert store.load(path)[0] == {"ends_at": current_window, "count": 0}


def test_protected_share_checks_attempt_budget_before_reading_keyed_metadata(monkeypatch):
    import app
    from cryptography.fernet import Fernet

    fixture = json.loads((Path(__file__).resolve().parents[1] / "Tests/CrossClient/cross-client.json").read_text())
    stub = json.loads(fixture["lockedStub"])
    metadata = json.loads(fixture["metaKeyedProcessing"])
    share = stub["id"]
    password = "synthetic recording passphrase"
    key = app.protected_share_key(password, stub)
    metadata["room"] = f"{share}-{key}"
    origin = "https://viewer.example.com"
    base = f"reel/v/{share}/"
    seen = []
    now = [1020]

    def read(_bucket, path):
        seen.append(path)
        return {base + "meta.json": stub, base + f"k/{key}/meta.json": metadata}.get(path)

    monkeypatch.setattr(app, "protected_share_metadata", read)
    monkeypatch.setattr(app.time, "time", lambda: now[0])
    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", origin)
    edge_secret = "fixture-secret-only".ljust(32, "!")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_INGRESS_TOKEN", edge_secret)
    monkeypatch.delenv("REEL_PROTECTED_SHARE_BUCKET", raising=False)
    store = FakeStore()
    client = create_app(store=store).test_client()

    def attempt(candidate=password, source=origin, ip="192.0.2.1", edge=edge_secret, forwarded="203.0.113.1"):
        return client.post("/protected-share/unlock", json={"id": share, "password": candidate}, headers={
            "Origin": source, "X-Reel-Share-Edge": edge, "X-Reel-Client-IP": ip, "X-Forwarded-For": forwarded,
        })

    assert attempt().status_code == 503
    assert not seen and not store.data
    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", "example-reel-media")
    monkeypatch.delenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE", raising=False)
    assert attempt().status_code == 503
    assert not seen and not store.data
    monkeypatch.setenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE", "reel")
    assert attempt().status_code == 503
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "example-reel")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_SIGNER", "share-signer@example-reel.iam.gserviceaccount.com")
    assert attempt().status_code == 503
    monkeypatch.setenv("REEL_PROTECTED_SHARE_MEDIA_SECRET", "malformed")
    assert attempt().status_code == 503
    assert not seen and not store.data
    monkeypatch.setenv("REEL_PROTECTED_SHARE_MEDIA_SECRET", Fernet.generate_key().decode())
    monkeypatch.setattr(app, "mint_protected_share_grant", lambda *_: "fixture-grant")
    monkeypatch.setattr(app, "protected_room_is_current", lambda _id, _room: True)
    assert attempt(source="https://elsewhere.example.com").status_code == 403
    assert attempt(edge="spoofed-edge").status_code == 403
    assert attempt(candidate="").status_code == 400
    assert not seen and not store.data

    for _ in range(app.SHARE_CLIENT_LIMIT):
        assert attempt(candidate="wrong synthetic passphrase").status_code == 404
    prior_reads = len(seen)
    blocked = attempt(forwarded="198.51.100.18")
    assert blocked.status_code == 429
    assert int(blocked.headers["Retry-After"]) == app.SHARE_CLIENT_WINDOW
    assert blocked.headers["Cache-Control"] == "no-store"
    assert len(seen) == prior_reads
    assert attempt(ip="192.0.2.2").status_code == 200
    assert store.load("share-unlock/recording/" + share)[0]["count"] == app.SHARE_CLIENT_LIMIT

    monkeypatch.setattr(app, "SHARE_ATTEMPT_LIMIT", app.SHARE_CLIENT_LIMIT)
    blocked = attempt(ip="192.0.2.3")
    assert blocked.status_code == 429
    assert int(blocked.headers["Retry-After"]) == app.SHARE_ATTEMPT_WINDOW

    now[0] += app.SHARE_ATTEMPT_WINDOW
    success = attempt()
    assert success.status_code == 200 and success.json["metadata"] == metadata
    assert success.json["mediaGateway"] is True and success.json["grant"] == "fixture-grant"
    assert success.headers["Cache-Control"] == "no-store"

    for invalid in (stub, {**metadata, "room": f"{share}-{'b' * 32}"}):
        monkeypatch.setattr(app, "protected_share_metadata", lambda _bucket, path: stub if path == base + "meta.json" else invalid)
        assert attempt().status_code == 404


def test_protected_share_state_failure_prevents_metadata_read(monkeypatch):
    import app
    from cryptography.fernet import Fernet

    class UnavailableStore(FakeStore):
        def cas(self, key, state, generation, **kwargs):
            raise PreconditionFailed("conflict")

    share = "r2" + "1" * 38
    origin = "https://viewer.example.com"
    seen = []

    def read(_bucket, path):
        seen.append(path)
        return {"id": share, "locked": True}

    monkeypatch.setattr(app, "protected_share_metadata", read)
    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", origin)
    edge_secret = "fixture-secret-only".ljust(32, "!")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_INGRESS_TOKEN", edge_secret)
    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", "example-reel-media")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE", "reel")
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "example-reel")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_SIGNER", "share-signer@example-reel.iam.gserviceaccount.com")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_MEDIA_SECRET", Fernet.generate_key().decode())
    response = create_app(store=UnavailableStore()).test_client().post(
        "/protected-share/unlock", json={"id": share, "password": "fixture passphrase"},
        headers={"Origin": origin, "X-Reel-Share-Edge": edge_secret, "X-Reel-Client-IP": "192.0.2.1"}
    )
    assert response.status_code == 503
    assert seen == []


def test_share_metadata_checks_expiry_and_pins_object_and_metadata_versions(monkeypatch):
    from app import protected_share_metadata
    from google.cloud import storage

    observed = []

    class Blob:
        generation = 8
        metageneration = 3
        size = 100
        metadata = {}

        def reload(self, **kwargs):
            assert kwargs == {"timeout": 2, "retry": None}

        def download_as_bytes(self, **kwargs):
            observed.append(kwargs)
            return b'{"locked":true}'

    blob = Blob()
    monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(
        bucket=lambda _: SimpleNamespace(blob=lambda _: blob)
    ))
    assert protected_share_metadata("example-reel", "fixture") == {"locked": True}
    assert observed == [{"if_generation_match": 8, "if_metageneration_match": 3, "timeout": 2, "retry": None}]

    blob.metadata = {"expiresAt": "1"}
    assert protected_share_metadata("example-reel", "fixture") is None
    assert len(observed) == 1

    def replaced(**kwargs):
        raise PreconditionFailed("metadata changed")

    blob.metadata = {}
    blob.download_as_bytes = replaced
    assert protected_share_metadata("example-reel", "fixture") is None


def test_share_grant_signs_only_the_validated_room_with_expiring_claims(monkeypatch):
    import app
    from cryptography.fernet import Fernet
    import google.auth
    from google.auth import iam, jwt

    fixture = json.loads((Path(__file__).resolve().parents[1] / "Tests/CrossClient/cross-client.json").read_text())
    stub = json.loads(fixture["lockedStub"])
    metadata = json.loads(fixture["metaKeyedProcessing"])
    recording = stub["id"]
    password = "synthetic recording passphrase"
    key = app.protected_share_key(password, stub)
    metadata["room"] = f"{recording}-{key}"
    now = 1700000000
    metadata["expiresAt"] = "2023-11-14T22:15:00Z"
    expected_expiry = (now + 100) * 1000
    origin = "https://viewer.example.com"
    signer = "share-signer@example-reel.iam.gserviceaccount.com"
    edge_secret = "fixture-secret-only".ljust(32, "!")
    created = []

    class TestSigner:
        key_id = "fixture-key-id"

        def sign(self, value):
            created.append(value)
            return b"fixture-signature"

    monkeypatch.setattr(google.auth, "default", lambda **_: (None, "example-reel"))

    def get_signer(_request, _credentials, email):
        assert email == signer
        return TestSigner()

    monkeypatch.setattr(iam, "Signer", get_signer)
    monkeypatch.setattr(app.time, "time", lambda: now)
    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", origin)
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "example-reel")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", "example-reel-media")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_INGRESS_TOKEN", edge_secret)
    monkeypatch.setenv("REEL_PROTECTED_SHARE_SIGNER", signer)
    monkeypatch.setenv("REEL_PROTECTED_SHARE_MEDIA_SECRET", Fernet.generate_key().decode())
    monkeypatch.setenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE", "reel")
    monkeypatch.setattr(app, "protected_room_is_current", lambda _id, _room: True)
    monkeypatch.setattr(app, "protected_share_metadata", lambda _bucket, path: metadata if "/k/" in path else stub)

    client = create_app(store=FakeStore()).test_client()
    request_data = {"id": recording, "password": password}
    headers = {"Origin": origin, "X-Reel-Share-Edge": edge_secret, "X-Reel-Client-IP": "192.0.2.1"}

    result = client.post("/protected-share/unlock", json=request_data, headers=headers)
    assert result.status_code == 200 and result.json["metadata"] == metadata
    assert result.json["grantExpiresAt"] == expected_expiry
    token = jwt.decode(result.json["grant"], verify=False)
    assert token["iss"] == token["sub"] == signer
    assert token["iat"] == now and token["exp"] == expected_expiry // 1000
    assert token["claims"] == {"reelShareRoom": metadata["room"], "reelShareExpiresMillis": expected_expiry}
    assert len(created) == 1

    metadata["room"] = "mismatched-room"
    assert client.post("/protected-share/unlock", json=request_data, headers=headers).status_code == 404
    assert len(created) == 1


def test_same_site_media_uses_scoped_cookie_ranges_and_legacy_playlist_paths(monkeypatch):
    import io
    import app
    from cryptography.fernet import Fernet

    fixture = json.loads((Path(__file__).resolve().parents[1] / "Tests/CrossClient/cross-client.json").read_text())
    stub = json.loads(fixture["lockedStub"])
    metadata = json.loads(fixture["metaKeyedProcessing"])
    recording = stub["id"]
    old_fixture_key = metadata["room"].removeprefix(recording + "-")
    password = "synthetic recording passphrase"
    key = app.protected_share_key(password, stub)
    metadata["room"] = f"{recording}-{key}"
    playlist_contents = fixture["playlistEvent"].replace(old_fixture_key, key).encode()
    bucket = "demo-reel.firebasestorage.app"
    origin = "https://viewer.example.com"
    base = "/protected-share/media/" + recording + "/"
    media_host = "https://media.example.com"
    edge_secret = "fixture-secret-only".ljust(32, "!")
    seen = []

    class MediaBlob:
        def __init__(self, value):
            self.value = value
            self.size = len(value)
            self.generation = 9
            self.metageneration = 2

        def download_as_bytes(self, **kwargs):
            assert kwargs["if_generation_match"] == 9
            assert kwargs["if_metageneration_match"] == 2
            return self.value

        def open(self, mode, **kwargs):
            assert mode == "rb"
            return io.BytesIO(self.download_as_bytes(**kwargs))

    def get_blob(request_bucket, path):
        assert request_bucket == bucket
        seen.append(path)
        if path.endswith("/video.mp4"):
            return MediaBlob(b"0123456789")
        return MediaBlob(playlist_contents)

    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", origin)
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", "example-reel")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", bucket)
    monkeypatch.setenv("REEL_PROTECTED_SHARE_INGRESS_TOKEN", edge_secret)
    monkeypatch.setenv("REEL_PROTECTED_SHARE_SIGNER", "share-signer@example-reel.iam.gserviceaccount.com")
    monkeypatch.setenv("REEL_PROTECTED_SHARE_MEDIA_SECRET", Fernet.generate_key().decode())
    monkeypatch.setenv("REEL_PROTECTED_SHARE_FIRESTORE_DATABASE", "reel")
    monkeypatch.setattr(app, "protected_room_is_current", lambda _id, _room: True)
    monkeypatch.setattr(app, "mint_protected_share_grant", lambda *_: "fixture")
    def metadata_at(_bucket, path):
        if path == f"reel/v/{recording}/k/{key}/meta.json":
            return metadata
        if path == f"reel/v/{recording}/meta.json":
            return stub
        return None

    monkeypatch.setattr(app, "protected_share_metadata", metadata_at)
    monkeypatch.setattr(app, "protected_share_blob", get_blob)

    store = FakeStore()
    client = create_app(store=store).test_client()
    assert client.get(base + "video.mp4", base_url=media_host).status_code == 404
    assert seen == []
    headers = {"Origin": origin, "X-Reel-Share-Edge": edge_secret, "X-Reel-Client-IP": "192.0.2.1"}
    assert client.post("/protected-share/unlock", base_url=media_host, json={"id": recording, "key": key}, headers=headers).status_code == 400
    unlock = client.post("/protected-share/unlock", base_url=media_host, json={"id": recording, "password": password}, headers=headers)
    assert unlock.status_code == 200 and unlock.json["mediaGateway"] is True
    assert all(value in unlock.headers["Set-Cookie"] for value in ("Secure", "HttpOnly", "SameSite=Lax", "Path=" + base))

    response = client.get(base + "video.mp4", base_url=media_host, headers={"Range": "bytes=3-5", "Origin": origin})
    assert response.status_code == 206 and response.data == b"345"
    assert response.headers["Content-Range"] == "bytes 3-5/10"
    etag = response.headers["ETag"]
    same = client.get(base + "video.mp4", base_url=media_host, headers={"Range": "bytes=6-", "If-Range": etag})
    assert same.status_code == 206 and same.data == b"6789"
    replacement = client.get(base + "video.mp4", base_url=media_host, headers={"Range": "bytes=6-", "If-Range": '"stale"'})
    assert replacement.status_code == 200 and replacement.data == b"0123456789"
    download = client.get(base + "video.mp4?download=1", base_url=media_host)
    assert download.headers["Content-Disposition"] == 'attachment; filename="recording.mp4"'
    assert response.headers["Cache-Control"] == "no-store"
    assert response.headers["Access-Control-Allow-Credentials"] == "true"
    assert client.get(base + "video.mp4", base_url=media_host, headers={"Range": "bytes=30-80"}).status_code == 416

    playlist = client.get(base + "video.m3u8", base_url=media_host)
    assert playlist.status_code == 200
    assert b'URI="init.mp4"' in playlist.data and b"\nseg00001.m4s\n" in playlist.data
    assert b"https://" not in playlist.data and key.encode() not in playlist.data
    registered = []
    database = object()
    monkeypatch.setattr(app, "protected_share_firestore", lambda: database)
    monkeypatch.setattr(app, "protected_room_is_current", lambda _id, _room: True)
    monkeypatch.setattr(app, "require_current_team_session", lambda *_: None)
    monkeypatch.setattr(app, "_verified_token", lambda token, _project: {
        "iss": f"https://securetoken.google.com/{_project}", "aud": _project,
        "sub": "existing-google-uid", "email": "reader@example.com", "email_verified": token == "valid",
    })
    monkeypatch.setattr(app, "register_verified_room_viewer", lambda *args: registered.append(args) or True)
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "example.com")
    route = base + "authorize"
    assert client.post(route, base_url=media_host, headers={"Origin": origin}).status_code == 401
    assert client.post(route, base_url=media_host, headers={"Origin": origin, "Authorization": "Bearer unverified"}).status_code == 403
    assert not registered
    assert client.post(route, base_url=media_host, headers={"Origin": origin, "Authorization": "Bearer valid"}).status_code == 204
    assert registered[0][:4] == (database, recording, metadata["room"], "existing-google-uid")

    before_renewal = dict(store.data)
    renewed = client.post(base + "renew", base_url=media_host, headers={"Origin": origin})
    assert renewed.status_code == 200 and renewed.json["metadata"] == metadata
    assert store.data == before_renewal

    stub["kdf"]["salt"] = "b" * 32
    assert client.get(base + "video.mp4", base_url=media_host).status_code == 404
    assert client.post(base + "renew", base_url=media_host, headers={"Origin": origin}).status_code == 404
    assert metadata_at(bucket, f"reel/v/{recording}/k/{key}/meta.json") == metadata
    assert client.post("/protected-share/unlock", base_url=media_host, json={"id": recording, "password": password}, headers=headers).status_code == 404


def test_owner_object_status_resolves_absent_optional_files_without_cross_owner_oracle(monkeypatch):
    import app
    from google.cloud import storage

    project = "example-reel"
    nonce = "1" * 32
    uid = "verified-owner"
    recording = "r2" + app.sha(f"reel-owner-v2:{uid}:{nonce}")[:38]
    key = "a" * 32
    root = f"reel/v/{recording}/"
    known = {root + "meta.json": {"ownerUid": uid}, root + f"k/{key}/video.mp4": {"ownerUid": uid}}
    reads = []

    class Blob:
        def __init__(self, path):
            self.path = path

        def reload(self, **kwargs):
            reads.append(self.path)
            if self.path not in known:
                raise NotFound("fixture absent")
            self.metadata = known[self.path]

    monkeypatch.setattr(storage, "Client", lambda: SimpleNamespace(bucket=lambda _: SimpleNamespace(blob=Blob)))
    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", "example-reel-media")
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "example.com")
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", project)
    monkeypatch.setattr(app, "require_current_team_session", lambda *_: None)
    monkeypatch.setattr(app, "_verified_token", lambda token, _project: {
        "iss": f"https://securetoken.google.com/{project}", "aud": project, "sub": token,
        "email": "internal@example.com", "email_verified": True,
    })
    client = create_app(store=FakeStore()).test_client()
    route = "/protected-share/owner-object"

    def probe(file, user, proof=None):
        return client.post(route, json={"id": recording, "key": key, "file": file, "nonce": proof},
                           headers={"Authorization": f"Bearer {user}"})

    assert probe("video.mp4", uid).json == {"exists": True}
    assert probe("thumb.jpg", uid).json == {"exists": False}
    reads.clear()
    assert probe("video.mp4", "different-user").status_code == 403
    assert probe("thumb.jpg", "different-user", nonce).status_code == 403
    assert reads == [root + "meta.json"] * 2

    del known[root + "meta.json"]
    assert probe("thumb.jpg", uid).status_code == 403
    assert probe("thumb.jpg", uid, nonce).json == {"exists": False}
    assert probe("nested/video.mp4", uid, nonce).status_code == 400


class FakeSink:
    next_result = "ok"
    preflight_fails = False

    def __init__(self, token):
        self.calls = []
        self.token = token
        self.result = self.next_result

    def close(self):
        pass

    def preflight(self, payload, target):
        if self.preflight_fails:
            raise NotionError("schema unavailable")
        return ["prepared"]

    def deliver(self, payload, target, identity, attempted, prepared=None):
        self.calls.append((identity, target, attempted))
        if self.result == "rejected":
            raise RejectedDelivery("test")
        if self.result == "uncertain":
            from app import UncertainDelivery
            raise UncertainDelivery("test")
        return {"page_id": "page-1", "url": "https://notion.test/page-1"}


@pytest.fixture
def setup(monkeypatch):
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "owner@example.com")
    monkeypatch.setenv("NOTION_TOKEN", "test-token")
    monkeypatch.setenv("NOTION_DEFAULT_DATA_SOURCE_ID", "private-target")
    store = FakeStore()
    instances = []

    def factory(token):
        sink = FakeSink(token)
        instances.append(sink)
        return sink

    claims = {"sub": "firebase-uid", "email": "owner@example.com", "email_verified": True,
              "iss": "https://securetoken.google.com/demo-reel", "aud": "demo-reel"}
    app = create_app(auth_verifier=lambda _token: claims, store=store, sink_factory=factory)
    app.testing = True
    return app.test_client(), store, instances, claims


def meeting(**changes):
    result = {"id": str(uuid.uuid4()), "title": "Weekly planning", "started_at": "2026-10-29T10:00:00Z",
              "attendees": ["owner@example.com"], "summary": "Plan next week.",
              "segments": [{"start": 0, "end": 1.25, "text": "Let's begin."}]}
    result.update(changes)
    return result


def post(client, path, payload, token="valid"):
    return client.post(path, data=json.dumps(payload), content_type="application/json",
                       headers={"Authorization": f"Bearer {token}"})


def index_entry(**changes):
    result = {"id": str(uuid.uuid4()), "title": "Recorded call", "started_at": "2026-10-29T10:00:00Z",
              "duration_seconds": 75, "transcript_status": "pending"}
    result.update(changes)
    return result


def test_health_and_preview(setup):
    client, _, _, _ = setup
    assert client.get("/health").json == {"status": "ok"}
    assert post(client, "/notion/preview", meeting()).json == {"name": "Private calls", "kind": "private"}


def test_auth_required_and_allowlist(setup):
    client, _, _, claims = setup
    assert client.post("/notion/preview", json=meeting()).status_code == 401
    claims["email"] = "intruder@example.com"
    assert post(client, "/notion/preview", meeting()).status_code == 403


@pytest.mark.parametrize("claims", [
    {"iss": "https://securetoken.google.com/wrong", "aud": "demo-reel", "sub": "u", "email_verified": True},
    {"iss": "https://securetoken.google.com/demo-reel", "aud": "wrong", "sub": "u", "email_verified": True},
    {"iss": "https://securetoken.google.com/demo-reel", "aud": "demo-reel", "sub": "u", "email_verified": False, "email": "owner@example.com"},
])
def test_firebase_claim_validation(monkeypatch, claims):
    from google.oauth2 import id_token
    monkeypatch.setattr(id_token, "verify_firebase_token", lambda *args, **kwargs: claims)
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "owner@example.com")
    with pytest.raises(BridgeError):
        verify_firebase("token")


def test_firebase_verifier_receives_google_auth_transport(monkeypatch):
    from google.auth.transport.requests import Request as GoogleAuthRequest
    from google.oauth2 import id_token
    claims = {"iss": "https://securetoken.google.com/demo-reel", "aud": "demo-reel",
              "sub": "uid", "email_verified": True, "email": "owner@example.com"}
    observed = {}

    def verifier(token, auth_request, audience):
        observed.update(token=token, request=auth_request, audience=audience)
        return claims

    monkeypatch.setattr("app.require_current_team_session", lambda *_: None)
    monkeypatch.setattr(id_token, "verify_firebase_token", verifier)
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "owner@example.com")
    assert verify_firebase("firebase-token") == claims
    assert isinstance(observed["request"], GoogleAuthRequest)
    assert callable(observed["request"])
    assert observed["audience"] == "demo-reel"


def test_second_organization_uses_configured_firebase_project_and_origins(monkeypatch):
    from google.oauth2 import id_token

    project = "cedar-meetings"
    origin = "https://meetings.cedar.example"
    owner = "owner@cedar.example"
    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "cedar.example")
    monkeypatch.setenv("REEL_FIREBASE_PROJECT", project)
    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", origin)
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", owner)
    claims = {"sub": "owner-uid", "email": owner, "email_verified": True,
              "iss": f"https://securetoken.google.com/{project}", "aud": project}
    audiences = []

    def verifier(token, auth_request, audience):
        audiences.append(audience)
        return claims

    monkeypatch.setattr("app.require_current_team_session", lambda *_: None)
    monkeypatch.setattr(id_token, "verify_firebase_token", verifier)
    client = create_app(store=FakeStore()).test_client()
    assert client.get("/meetings", headers={"Authorization": "Bearer token"}).json == {"meetings": []}
    assert post(client, "/notion/preview", meeting()).status_code == 200
    assert audiences == [project, project]

    preflight = client.options("/meetings", headers={"Origin": origin})
    assert preflight.status_code == 204
    assert preflight.headers["Access-Control-Allow-Origin"] == origin
    for untrusted in (origin + ".evil", "https://demo-reel-web.web.app"):
        assert client.options("/meetings", headers={"Origin": untrusted}).status_code == 403

    claims["aud"] = "demo-reel"
    assert post(client, "/notion/preview", meeting()).status_code == 401
    claims["aud"] = project
    claims["iss"] = "https://securetoken.google.com/demo-reel"
    assert post(client, "/notion/preview", meeting()).status_code == 401

    monkeypatch.delenv("REEL_FIREBASE_PROJECT")
    monkeypatch.delenv("REEL_ALLOWED_ORIGINS")
    assert post(client, "/notion/preview", meeting()).status_code == 401
    assert client.options("/meetings", headers={"Origin": origin}).status_code == 403


def test_payload_limits_and_client_cannot_select_destination(setup):
    client, _, _, _ = setup
    assert post(client, "/notion/preview", meeting(target="attacker", token="x")).status_code == 400
    assert post(client, "/notion/preview", meeting(segments=[{"start": float("inf"), "end": 2, "text": "x"}])).status_code == 400
    assert post(client, "/notion/preview", meeting(id="not-a-uuid-00000000000000000000000")).status_code == 400
    big = meeting(summary="x" * (301 * 1024))
    assert post(client, "/notion/preview", big).status_code == 413


def test_delivery_duplicate_reconciles_without_second_create(setup):
    client, _, sinks, _ = setup
    payload = meeting()
    first = post(client, "/notion/deliver", payload)
    second = post(client, "/notion/deliver", payload)
    assert first.status_code == second.status_code == 200
    assert first.json["verified"] is True
    assert sinks[0].calls[0][1] == "private-target"
    assert sinks[1].calls[0][2] is True
    indexed = client.get("/meetings", headers={"Authorization": "Bearer valid"})
    record = indexed.json["meetings"][0]
    assert indexed.headers["Cache-Control"] == "no-store"
    assert record["id"] == payload["id"] and record["notion_verified"] is True
    updated = post(client, "/meetings", {"id": payload["id"], "title": "Renamed call",
        "started_at": payload["started_at"], "duration_seconds": 1.25, "transcript_status": "ready",
        "share_id": "a1b2c3d4e5f60789", "recording_source": "browser"})
    assert updated.status_code == 200
    updated_record = updated.json["meetings"][0]
    assert (updated_record["title"] == "Renamed call" and updated_record["notion_page_id"] == "page-1"
            and updated_record["share_id"] == "a1b2c3d4e5f60789"
            and updated_record["recording_source"] == "browser")
    assert post(client, "/notion/deliver", payload).status_code == 200
    reread = client.get("/meetings", headers={"Authorization": "Bearer valid"}).json["meetings"][0]
    assert reread["share_id"] == "a1b2c3d4e5f60789" and reread["recording_source"] == "browser"


def test_meeting_index_is_auth_scoped_and_delete_only_hides_metadata(setup):
    client, _, _, claims = setup
    entry = index_entry()
    assert client.get("/meetings").status_code == 401
    assert post(client, "/meetings", entry).status_code == 200
    assert client.get("/meetings", headers={"Authorization": "Bearer valid"}).json["meetings"][0]["id"] == entry["id"]
    claims["sub"] = "different-firebase-uid"
    assert client.get("/meetings", headers={"Authorization": "Bearer valid"}).json == {"meetings": []}
    assert client.delete(f"/meetings/{entry['id']}", headers={"Authorization": "Bearer valid"}).status_code == 404
    claims["sub"] = "firebase-uid"
    assert client.delete(f"/meetings/{entry['id']}", headers={"Authorization": "Bearer valid"}).status_code == 200
    assert client.get("/meetings", headers={"Authorization": "Bearer valid"}).json == {"meetings": []}


def test_meeting_index_rejects_receipt_fields_and_retries_index_cas(setup):
    client, store, _, _ = setup
    assert post(client, "/meetings", index_entry(notion_url="https://attacker.example")).status_code == 400
    assert post(client, "/meetings", index_entry(share_id="INVALID_share_id")).status_code == 400
    assert post(client, "/meetings", index_entry(recording_source="server")).status_code == 400
    valid_share = index_entry(share_id="0123456789abcdef")
    assert post(client, "/meetings", valid_share).status_code == 200
    original_cas = store.cas
    attempts = {"count": 0}

    def flaky_cas(key, state, generation):
        if key.startswith("index/") and attempts["count"] < 2:
            attempts["count"] += 1
            raise RuntimeError("index CAS race")
        return original_cas(key, state, generation)

    store.cas = flaky_cas
    response = post(client, "/meetings", index_entry())
    assert response.status_code == 200 and attempts["count"] == 2


def test_uncertain_retry_never_blind_creates(setup):
    client, _, sinks, _ = setup
    payload = meeting()
    FakeSink.next_result = "uncertain"
    first = post(client, "/notion/deliver", payload)
    second = post(client, "/notion/deliver", payload)
    FakeSink.next_result = "ok"
    assert first.status_code == second.status_code == 503
    assert sinks[1].calls[0][2] is True


def test_gcs_generation_race_fails_closed(setup):
    client, store, sinks, _ = setup
    store.cas = lambda *_args: (_ for _ in ()).throw(RuntimeError("race"))
    assert post(client, "/notion/deliver", meeting()).status_code == 503
    assert sinks[0].calls == []


def test_preflight_failure_does_not_reserve_and_rejected_same_body_can_retry(setup):
    client, store, _, _ = setup
    payload = meeting()
    FakeSink.preflight_fails = True
    response = post(client, "/notion/deliver", payload)
    FakeSink.preflight_fails = False
    assert response.status_code == 503
    assert store.data == {}

    FakeSink.next_result = "rejected"
    assert post(client, "/notion/deliver", payload).status_code == 422
    FakeSink.next_result = "ok"
    assert post(client, "/notion/deliver", payload).status_code == 200


def test_cors_origins_are_exact(setup, monkeypatch):
    client, _, _, _ = setup
    good = client.options("/notion/preview", headers={"Origin": "https://demo-reel-web.web.app"})
    bad = client.options("/notion/preview", headers={"Origin": "https://evil.example"})
    assert good.status_code == 204 and good.headers["Access-Control-Allow-Origin"] == "https://demo-reel-web.web.app"
    assert bad.status_code == 403
    local = client.options("/notion/preview", headers={"Origin": "http://localhost:3000"})
    assert local.status_code == 403
    mission_control = client.options("/meetings", headers={"Origin": "https://library.northwind.example"})
    assert mission_control.status_code == 204
    monkeypatch.setenv("REEL_ALLOWED_ORIGINS", "http://localhost:3000")
    local = client.options("/notion/preview", headers={"Origin": "http://localhost:3000"})
    assert local.status_code == 204


def test_owner_expiry_revokes_download_token_in_the_same_conditional_patch(monkeypatch):
    import app
    from google.api_core.exceptions import PreconditionFailed

    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", "example-reel-media")
    monkeypatch.setattr(app, "verified_share_user", lambda value: value.removeprefix("Bearer "))
    patches = []
    loaded = []

    class Blob:
        generation = 9
        cache_control = "public, max-age=3600"

        def __init__(self):
            self.metageneration = 3 + len(loaded)
            self.metadata = {"ownerUid": "fixture-owner", "firebaseStorageDownloadTokens": "old-token", "other": "untouched"}

        def patch(self, **snapshot):
            patches.append((dict(self.metadata), self.cache_control, snapshot))
            if len(patches) == 1:
                raise PreconditionFailed("object metadata changed")

    def load(bucket, share_id, key, file, uid, nonce):
        if uid != "fixture-owner":
            raise app.BridgeError("Recording access denied", 403)
        assert bucket == "example-reel-media" and key is None and file == "video.mp4"
        blob = Blob()
        loaded.append(blob)
        return blob

    monkeypatch.setattr(app, "load_owned_share_object", load)
    client = create_app(store=FakeStore()).test_client()
    body = {"id": "r2abcdefghijklmnopqrst", "nonce": None, "key": None, "file": "video.mp4", "expiresAt": "1000"}
    route = "/protected-share/owner-access"
    assert client.post(route, json=body, headers={"Authorization": "Bearer another-user"}).status_code == 403
    assert client.post(route, json={**body, "file": "../other"}).status_code == 400
    assert not patches
    assert client.post(route, json=body, headers={"Authorization": "Bearer fixture-owner"}).status_code == 204
    assert len(patches) == 2
    for generation, (metadata, cache, snapshot) in enumerate(patches, start=3):
        assert metadata == {"ownerUid": "fixture-owner", "firebaseStorageDownloadTokens": None,
                            "expiresAt": "1000", "other": "untouched"}
        assert cache == "private, no-store"
        assert snapshot["if_generation_match"] == 9 and snapshot["if_metageneration_match"] == generation


def test_required_upload_finalization_cannot_succeed_for_absent_expiring_object(monkeypatch):
    import app

    monkeypatch.setenv("REEL_PROTECTED_SHARE_BUCKET", "example-reel-media")
    monkeypatch.setattr(app, "verified_share_user", lambda _: "owner")
    monkeypatch.setattr(app, "load_owned_share_object", lambda *_: None)
    client = create_app(store=FakeStore()).test_client()
    body = {"id": "syntheticshare0001", "nonce": None, "key": None, "file": "video.mp4", "expiresAt": "1000"}
    route = "/protected-share/owner-access"
    assert client.post(route, json=body).status_code == 204
    assert client.post(route, json={**body, "required": True}).status_code == 404


def test_private_meeting_sync_is_owner_only_resumable_and_separate_from_delivery(setup):
    client, store, _, claims = setup
    entry = index_entry(recording_source="mac", interrupted=True)
    path = f"/meetings/{entry['id']}/private"
    headers = {"Authorization": "Bearer valid"}
    assert client.get(path).status_code == 401
    assert client.get(path, headers=headers).status_code == 404
    assert post(client, "/meetings", entry).status_code == 200
    assert client.get(path, headers=headers).json["meeting"]["interrupted"]
    body = dict(summary="Sample", transcript="Testing", audio_bytes=4, audio_version="a" * 64)
    assert post(client, path, dict(body, owner="other")).status_code == 400
    assert post(client, path, body).json == {"uploaded": 0}
    chunk = path + "/0?version=" + body["audio_version"]
    assert client.get(chunk, headers=headers).status_code == 409
    assert client.post(chunk, headers=headers, data=b"x").status_code == 409
    assert client.post(chunk, headers=headers, data=b"test").status_code == 200
    assert client.post(chunk, headers=headers, data=b"test").json == {"uploaded": 4}
    assert client.post(chunk, headers=headers, data=b"oops").status_code == 409
    assert client.get(chunk[:-64] + "b" * 64, headers=headers).status_code == 409
    assert post(client, path, body).json == {"uploaded": 4}
    assert client.get(chunk, headers=headers).data == b"test"
    assert "transcript" not in client.get("/meetings", headers=headers).json["meetings"][0]
    claims["sub"] = "different-uid"
    assert client.get(path, headers=headers).status_code == 404
    assert client.get(chunk, headers=headers).status_code == 404
    claims["sub"] = "firebase-uid"
    assert client.delete(path[:-8], headers=headers).status_code == 200
    assert not any(key.startswith("private-meetings/") for key in store.data)


def test_team_session_is_current_for_meetings_and_recordings(monkeypatch):
    from app import verified_share_user
    from unittest.mock import Mock

    monkeypatch.setenv("REEL_ORGANIZATION_DOMAIN", "example.com")
    monkeypatch.setenv("REEL_ALLOWED_EMAILS", "owner@example.com")
    claims = dict(iss="https://securetoken.google.com/demo-reel", aud="demo-reel", sub="uid",
                  email_verified=True, email="owner@example.com", auth_time=100, iat=125, exp=4102444800)
    signature = Mock(return_value=claims)
    monkeypatch.setattr("google.oauth2.id_token.verify_firebase_token", signature)
    account = dict(localId="uid", email=claims["email"], emailVerified=True, validSince="100")
    lookup = Mock(return_value=account)
    monkeypatch.setattr("reel_organization._team_account", lookup)
    client = create_app(store=FakeStore()).test_client()
    auth = "Bearer " + uuid.uuid4().hex
    headers = {"Authorization": auth}
    assert client.get("/meetings", headers=headers).status_code == 200
    assert verified_share_user(auth) == "uid"
    account["validSince"] = "101"
    assert client.get("/meetings", headers=headers).status_code == 401
    with pytest.raises(BridgeError) as error:
        verified_share_user(auth)
    assert error.value.status == 401
    lookup.side_effect = TimeoutError("private error")
    response = client.get("/meetings", headers=headers)
    assert response.status_code == 401 and b"private" not in response.data
    assert signature.call_count == 1 and lookup.call_count == 5
