#!/usr/bin/env python3
"""Render a deployment's client configuration and rules locally."""
import argparse
import hashlib
import json
import re
import shlex
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
HOST = rf"{LABEL}(?:\.{LABEL})+"
OAUTH = r"[A-Za-z0-9_-]+\.apps\.googleusercontent\.com"


def url(value, *, origin=False, local=False):
    if not isinstance(value, str) or re.search(r"[\s\\?#*]", value):
        raise ValueError("invalid URL")
    parts = urlsplit(value)
    loopback = parts.hostname in ("localhost", "127.0.0.1", "::1")
    if (not parts.hostname or parts.username is not None or parts.password is not None
            or (not loopback and not re.fullmatch(HOST, parts.hostname))
            or parts.scheme not in (("http", "https") if local and loopback else ("https",))
            or (origin and parts.path not in ("", "/"))):
        raise ValueError("invalid URL")
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    default_port = 443 if parts.scheme == "https" else 80
    port = f":{parts.port}" if parts.port is not None and parts.port != default_port else ""
    return f"{parts.scheme}://{host}{port}{parts.path.rstrip('/')}"


def valid_storage_bucket(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]", value):
        return False
    parts = value.split(".")
    return (all(0 < len(part) <= 63 for part in parts)
            and not (len(parts) == 4 and all(part.isdigit() and int(part) <= 255 for part in parts)))


def render(source, storage_fragment=None, root=ROOT, *, staging_project=None, live_web_origin=None):
    config = json.loads(source.read_text(encoding="utf-8"))
    access = config.get("accountAccess", "organization")
    if access not in ("organization", "public"):
        raise ValueError("invalid accountAccess")
    is_public = access == "public"
    patterns = {"allowedEmailDomain": rf"(?:{HOST})?" if is_public else HOST,
                "projectID": r"[a-z][a-z0-9-]{4,28}[a-z0-9]",
                "apiKey": r"[A-Za-z0-9_-]+", "authDomain": HOST,
                "firestoreDatabase": r"(?:[a-z][a-z0-9-]*|\(default\))",
                "viewerPath": r"[A-Za-z0-9_-]+"}
    client = {"accountAccess": "public"} if is_public else {}
    if not valid_storage_bucket(config.get("bucket")):
        raise ValueError("invalid bucket")
    client["bucket"] = config["bucket"]
    for key, pattern in patterns.items():
        value = config.get(key, "" if is_public and key == "allowedEmailDomain" else None)
        if not isinstance(value, str) or not re.fullmatch(pattern, value) or len(value) > 253:
            raise ValueError(f"invalid {key}")
        client[key] = value
    if is_public and any(config.get(key) for key in
                         ("googleClientID", "googleDesktopClientId", "deliveryServiceURL", "speechServiceURL")):
        raise ValueError("public signup uses the browser clients and private cloud notes")
    if is_public and storage_fragment:
        raise ValueError("public signup requires a dedicated storage bucket")
    for key in ("googleClientID", "googleDesktopClientId"):
        value = config.get(key, "")
        if not isinstance(value, str) or (value and not re.fullmatch(OAUTH, value)):
            raise ValueError(f"invalid {key}")
        client[key] = value
    for key in ("viewerBase", "webBase"):
        client[key] = url(config[key], origin=True, local=True)
    if "tabRecorderURL" in config:
        capture_url = url(config["tabRecorderURL"], local=True)
        if not urlsplit(capture_url).path:
            raise ValueError("tabRecorderURL must include a path")
        client["tabRecorderURL"] = capture_url
    for key in ("recorderDownloadURL", "notetakerDownloadURL"):
        if config.get(key):
            client[key] = url(config[key])
    for key in ("meetingServiceURL", "deliveryServiceURL", "speechServiceURL"):
        value = config.get(key, "")
        client[key] = url(value, origin=True) if value != "" else "https://unconfigured.invalid"
    origins = config["allowedOrigins"]
    if not isinstance(origins, list) or not origins:
        raise ValueError("allowedOrigins must list explicit origins")
    origins = [url(item, origin=True, local=True) for item in origins]
    notes = url(config["notesBaseURL"], local=True)
    client["notesBaseURL"] = notes
    env = {"REEL_ORGANIZATION_DOMAIN": client["allowedEmailDomain"], "REEL_FIREBASE_PROJECT": client["projectID"],
           "REEL_MEETING_ALLOWED_DOMAIN": client["allowedEmailDomain"],
           "REEL_ALLOWED_ORIGINS": ",".join(origins), "REEL_NOTES_BASE_URL": notes}
    protected_unlock = config.get("protectedShareUnlock", False)
    protected_rules = config.get("protectedShareRules", False)
    if type(protected_unlock) is not bool or type(protected_rules) is not bool:
        raise ValueError("invalid protected-share opt-in")
    if protected_rules and not protected_unlock:
        raise ValueError("protectedShareRules requires the protected viewer and publisher")
    compatible_public = config.get("allowOlderPublicUploads", False)
    if type(compatible_public) is not bool or (compatible_public and (not protected_rules or is_public)):
        raise ValueError("allowOlderPublicUploads requires an organization with protectedShareRules")
    has_legacy_owners = "legacyCreateOwnerHashes" in config
    legacy_owners = config.get("legacyCreateOwnerHashes", {})
    hash_pattern = re.compile(r"[a-f0-9]{64}")
    if not isinstance(legacy_owners, dict) or any(
        not hash_pattern.fullmatch(share) or not isinstance(owner, str) or not hash_pattern.fullmatch(owner)
        for share, owner in legacy_owners.items()
    ):
        raise ValueError("legacyCreateOwnerHashes must map SHA-256 share ID hashes to SHA-256 owner UID hashes")
    if is_public and legacy_owners:
        raise ValueError("public signup does not allow legacyCreateOwnerHashes entries")
    allow_any_legacy_create = not is_public and not has_legacy_owners
    if protected_unlock:
        service = url(config.get("protectedShareServiceURL"), origin=True)
        if service != client["viewerBase"] or service not in origins:
            raise ValueError("protectedShareServiceURL must use the canonical viewer HTTPS origin in allowedOrigins")
        if not is_public and not has_legacy_owners:
            raise ValueError("protectedShareUnlock requires explicit legacyCreateOwnerHashes for organization deployments")
        client["protectedShareUnlock"] = True
        client["protectedShareServiceURL"] = service
        env["REEL_PROTECTED_SHARE_BUCKET"] = client["bucket"]
        env["REEL_PROTECTED_SHARE_FIRESTORE_DATABASE"] = client["firestoreDatabase"]
    if is_public:
        env["REEL_ACCOUNT_ACCESS"] = "public"
        del env["REEL_MEETING_ALLOWED_DOMAIN"]
    callback_origin_value = config.get("calendarOAuthCallbackOrigin", "")
    if callback_origin_value and not (staging_project and live_web_origin):
        raise ValueError("a Calendar OAuth callback origin is allowed only for explicit public staging")
    if staging_project is not None or live_web_origin is not None or "publicStagingUIDs" in config:
        if not is_public or not staging_project or client["projectID"] != staging_project or not live_web_origin:
            raise ValueError("public staging requires the explicit matching public Firebase project and live web origin")
        web_origin = url(client["webBase"], origin=True)
        live_origin = url(live_web_origin, origin=True)
        meeting_origin = client["meetingServiceURL"]
        callback_origin = url(callback_origin_value, origin=True) if callback_origin_value else meeting_origin
        if (web_origin == live_origin or origins != [web_origin] or client["viewerBase"] != web_origin
                or notes != web_origin + "/notetaker" or meeting_origin in (web_origin, live_origin, "https://unconfigured.invalid")
                or (callback_origin_value and callback_origin in (web_origin, live_origin, meeting_origin))):
            raise ValueError("public staging requires its own HTTPS web and meeting API origins")
        uids = config.get("publicStagingUIDs")
        if (not isinstance(uids, list) or not uids
                or not all(isinstance(uid, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", uid) for uid in uids)
                or len(uids) != len(set(uids))):
            raise ValueError("public staging requires a nonempty list of distinct Firebase UIDs")
        env.update(REEL_PUBLIC_STAGING="1", REEL_PUBLIC_STAGING_UIDS=",".join(uids),
                   MEETING_SERVICE_URL=meeting_origin,
                   REEL_CALENDAR_OAUTH_REDIRECT_URI=callback_origin + "/calendar/oauth/callback")
        if callback_origin_value:
            env["REEL_CALENDAR_OAUTH_CALLBACK_ORIGIN"] = callback_origin
    rules = {}
    # DNS labels contain only letters, digits and internal hyphens. Quote every dot in RE2.
    domain_pattern = client["allowedEmailDomain"].replace(".", "[.]")
    for name in ("firestore.rules", "storage.rules"):
        template = (ROOT / "firebase" / name).read_text(encoding="utf-8")
        marker = "false /* __ORGANIZATION_DOMAIN__ */"
        if template.count(marker) != 1:
            raise ValueError(f"missing domain predicate in {name}")
        owner_marker = "{} /* __LEGACY_CREATE_OWNER_HASHES__ */"
        if template.count(owner_marker) != 1:
            raise ValueError(f"missing legacy create owner map in {name}")
        predicate = r"request.auth.token.email.lower().matches('^[^@\\s<>]+@" + domain_pattern + "$')"
        if is_public:
            predicate = "request.auth.token.firebase.sign_in_provider == 'google.com'"
        template = template.replace("false /* __ENABLE_PERSONAL_NOTES__ */", "true" if is_public else "false")
        if protected_unlock and name == "firestore.rules":
            publishing_marker = "false /* __ALLOW_PROTECTED_ROOM_PUBLISHING__ */"
            if template.count(publishing_marker) != 1:
                raise ValueError("missing protected room publishing predicate in firestore.rules")
            template = template.replace(publishing_marker, "true")
        if compatible_public:
            template = template.replace("false /* __COMPATIBLE_PUBLIC_WRITES__ */", "true")
        if protected_rules:
            template = template.replace("false /* __REQUIRE_SHARE_GRANT__ */", "true")
        rules[name] = (template.replace(marker, predicate)
                       .replace(owner_marker, json.dumps(legacy_owners, sort_keys=True))
                       .replace("false /* __ALLOW_ANY_LEGACY_CREATE__ */", "true" if allow_any_legacy_create else "false")
                       .replace("true /* __ALLOW_LEGACY_WRITES__ */", "false" if is_public else "true"))
    fragment = storage_fragment.read_text(encoding="utf-8") if storage_fragment else ""
    rules["storage.rules"] = rules["storage.rules"].replace("// __ADDITIONAL_STORAGE_RULES__", fragment)
    cors = json.loads((ROOT / "firebase/cors.json").read_text(encoding="utf-8"))
    cors[0]["origin"] = origins
    rules["cors.json"] = json.dumps(cors, indent=2) + "\n"
    public = json.dumps(client, indent=2) + "\n"
    outputs = {name: public for name in (".reel/organization.json", "web/organization.json", "desktop-windows/organization.json")}
    if "sharedRecorderTranscription" in config:
        shared_transcription = config["sharedRecorderTranscription"]
        if type(shared_transcription) is not bool:
            raise ValueError("invalid sharedRecorderTranscription")
        outputs["web/organization.json"] = json.dumps({**client, "sharedRecorderTranscription": shared_transcription}, indent=2) + "\n"
    outputs[".reel/backend.env"] = "".join(f"{key}={shlex.quote(value)}\n" for key, value in env.items())
    outputs.update({f".reel/firebase/{name}": data for name, data in rules.items()})
    deployment = json.loads((ROOT / "firebase.json").read_text(encoding="utf-8"))
    if "recorderDownloadURL" in client:
        for hosting in deployment["hosting"]:
            for redirect in hosting.get("redirects", []):
                if redirect["source"] in ("/download", "/download.html"):
                    redirect["destination"] = client["recorderDownloadURL"]
    if "legacyCaptureRedirectURL" in config:
        destination = url(config["legacyCaptureRedirectURL"])
        target = urlsplit(destination)
        source_origin = urlsplit(client["webBase"])
        if not target.path or (target.scheme, target.netloc) == (source_origin.scheme, source_origin.netloc):
            raise ValueError("legacyCaptureRedirectURL must include a path on a different origin")
        for hosting in deployment["hosting"]:
            hosting.setdefault("redirects", [])[:0] = [
                {"source": path, "destination": destination, "type": 302}
                for path in ("/record", "/record.html")
            ]
            hosting.setdefault("rewrites", []).append({"source": "/record-local", "destination": "/record.html"})
            hosting.setdefault("headers", []).append({
                "source": "/record-local",
                "headers": [
                    {"key": "Cache-Control", "value": "no-cache"},
                    {"key": "X-Robots-Tag", "value": "noindex"},
                ],
            })
    legacy_hosts = config.get("legacyViewerHosts", [])
    if not isinstance(legacy_hosts, list) or any(
        not isinstance(host, str) or not re.fullmatch(HOST, host) for host in legacy_hosts
    ):
        raise ValueError("invalid legacyViewerHosts")
    if protected_unlock and client["webBase"] != client["viewerBase"]:
        web_host = urlsplit(client["webBase"]).hostname
        if web_host != urlsplit(client["viewerBase"]).hostname and web_host not in legacy_hosts:
            legacy_hosts = [*legacy_hosts, web_host]
    viewer = (ROOT / "web/v.html").read_text(encoding="utf-8")
    bucket_marker = 'data-storage-bucket=""'
    if viewer.count(bucket_marker) != 1:
        raise ValueError("missing early metadata bucket in web/v.html")
    viewer = viewer.replace(bucket_marker, f'data-storage-bucket="{client["bucket"]}"')
    if legacy_hosts and client["webBase"] != client["viewerBase"]:
        canonical_host = urlsplit(client["viewerBase"]).hostname
        if canonical_host in legacy_hosts:
            raise ValueError("legacyViewerHosts cannot include the canonical viewer host")
        marker = 'data-legacy-hosts="" data-canonical-base=""'
        if viewer.count(marker) != 1:
            raise ValueError("missing legacy redirect attributes in web/v.html")
        canonical_base = f'{client["viewerBase"]}/{client["viewerPath"]}/'
        viewer = viewer.replace(
            marker, f'data-legacy-hosts="{" ".join(legacy_hosts)}" data-canonical-base="{canonical_base}"'
        )
    outputs["web/v-configured.html"] = viewer
    for hosting in deployment["hosting"]:
        for rewrite in hosting.get("rewrites", []):
            if rewrite["source"] == "/v/**":
                rewrite["destination"] = "/v-configured.html"
    deployment["storage"] = [{"target": "main", "rules": ".reel/firebase/storage.rules"}]
    deployment["firestore"] = [{"database": client["firestoreDatabase"], "rules": ".reel/firebase/firestore.rules"}]
    outputs["firebase.local.json"] = json.dumps(deployment, indent=2) + "\n"
    extension_home = client.get("tabRecorderURL", client["webBase"])
    parts = urlsplit(extension_home)
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    recorder_path = parts.path or "/record"
    matches = [f"{parts.scheme}://{host}{page}*" for page in (recorder_path, "/notetaker")]
    # The team library redirects its legacy /reel path to the branded /notetaker page.
    notes_url = urlsplit(client["notesBaseURL"])
    if not is_public and notes_url.scheme == "https" and notes_url.path.rstrip("/") == "/reel":
        workspace_origin = f"https://{notes_url.netloc}"
        if workspace_origin != client["webBase"]:
            pattern = workspace_origin + "/notetaker*"
            if pattern not in matches:
                matches.append(pattern)
    extension = ROOT / "browser-extension"
    manifest = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))
    manifest["homepage_url"] = extension_home
    scope = hashlib.sha256(f'{client["projectID"]}\n{client["allowedEmailDomain"]}'.encode()).hexdigest()
    manifest["version_name"] = f'{manifest["version"]} ({scope})'
    manifest["host_permissions"].extend(matches)
    manifest["content_scripts"].append({"matches": matches, "js": ["organization.js", "reel-relay.js"], "run_at": "document_idle"})
    outputs[".reel/browser-extension/manifest.json"] = json.dumps(manifest, indent=2) + "\n"
    for name in ("organization.js", "parser.js", "content.js", "background.js", "reel-relay.js",
                 "current-tab.js", "popup.html", "popup.js", "brand.css"):
        outputs[f".reel/browser-extension/{name}"] = (extension / name).read_text(encoding="utf-8")
    for name, data in outputs.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data, encoding="utf-8")
    package = root / ".reel/browser-extension"
    bundled_assets = ("icon128.png", "OpenSans-Variable.ttf", "OFL-OpenSans.txt",
                      "Spectral-SemiBold.ttf", "OFL-Spectral.txt")
    for name in bundled_assets:
        (package / name).write_bytes((extension / name).read_bytes())
    downloads = root / "web/downloads"
    downloads.mkdir(parents=True, exist_ok=True)
    archive = downloads / f'reel-meeting-prompt-{manifest["version"]}.zip'
    members = [Path(name).name for name in outputs if name.startswith(".reel/browser-extension/")]
    with zipfile.ZipFile(archive, "w") as bundle:
        for name in sorted([*members, *bundled_assets]):
            bundle.writestr(zipfile.ZipInfo(name), (package / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, nargs="?", default=ROOT / "organization.local.json")
    parser.add_argument("--storage-fragment", type=Path, help="deployment-owned rules inside the bucket match")
    parser.add_argument("--output-dir", type=Path, default=ROOT, help="output tree for a staged build or emulator test")
    parser.add_argument("--staging-project", help="expected Firebase project for a public Notetaker staging build")
    parser.add_argument("--live-web-origin", help="existing public Recorder HTTPS origin excluded from staging")
    args = parser.parse_args()
    try:
        render(args.source, args.storage_fragment, args.output_dir,
               staging_project=args.staging_project, live_web_origin=args.live_web_origin)
    except (KeyError, ValueError, OSError, TypeError) as exc:
        parser.exit(1, f"Could not configure organization: {exc}\n")
