import hashlib
import io
import json
import re
import runpy
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
render = runpy.run_path(str(ROOT / "scripts/configure-organization.py"))["render"]


class OrganizationConfigurationTests(unittest.TestCase):
    def test_shared_recorder_transcription_is_an_explicit_web_only_flag(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            self.assertNotIn("sharedRecorderTranscription", json.loads((root / "web/organization.json").read_text()))
            for value in (True, False):
                source.write_text(json.dumps(config | {"sharedRecorderTranscription": value}))
                render(source, root=root)
                self.assertIs(json.loads((root / "web/organization.json").read_text())["sharedRecorderTranscription"], value)
                self.assertNotIn("sharedRecorderTranscription", json.loads((root / ".reel/organization.json").read_text()))
            source.write_text(json.dumps(config | {"sharedRecorderTranscription": "true"}))
            with self.assertRaisesRegex(ValueError, "sharedRecorderTranscription"):
                render(source, root=root)

    def test_download_pages_default_to_public_releases_and_follow_the_configuration(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            redirects = [r for h in json.loads((root / "firebase.local.json").read_text())["hosting"]
                         for r in h.get("redirects", []) if r["source"] in ("/download", "/download.html")]
            self.assertEqual({r["destination"] for r in redirects},
                             {"https://github.com/rocketshiphq/recorder-ai/releases/latest"})
            self.assertNotIn("recorderDownloadURL", json.loads((root / "web/organization.json").read_text()))
            config.update(recorderDownloadURL="https://downloads.northwind.example/recorder/",
                          notetakerDownloadURL="https://downloads.northwind.example/notetaker")
            source.write_text(json.dumps(config))
            render(source, root=root)
            client = json.loads((root / "web/organization.json").read_text())
            self.assertEqual(client["recorderDownloadURL"], "https://downloads.northwind.example/recorder")
            self.assertEqual(client["notetakerDownloadURL"], "https://downloads.northwind.example/notetaker")
            redirects = [r for h in json.loads((root / "firebase.local.json").read_text())["hosting"]
                         for r in h.get("redirects", []) if r["source"] in ("/download", "/download.html")]
            self.assertEqual({r["destination"] for r in redirects}, {"https://downloads.northwind.example/recorder"})
            config.update(recorderDownloadURL="http://downloads.northwind.example/recorder")
            source.write_text(json.dumps(config))
            with self.assertRaises(ValueError):
                render(source, root=root)

    def test_protected_share_metadata_gateway_requires_explicit_opt_in(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            env = root / ".reel/backend.env"
            browser = root / "web/organization.json"
            self.assertNotIn("REEL_PROTECTED_SHARE_BUCKET", env.read_text())
            self.assertNotIn("protectedShareUnlock", json.loads(browser.read_text()))

            config.update(protectedShareUnlock=True, protectedShareServiceURL="https://meeting.example.com")
            source.write_text(json.dumps(config))
            with self.assertRaisesRegex(ValueError, "canonical viewer HTTPS origin"):
                render(source, root=root)
            config["protectedShareServiceURL"] = config["viewerBase"]
            config["allowedOrigins"].append(config["viewerBase"])
            source.write_text(json.dumps(config))
            with self.assertRaisesRegex(ValueError, "legacyCreateOwnerHashes"):
                render(source, root=root)
            config["legacyCreateOwnerHashes"] = {}
            source.write_text(json.dumps(config))
            render(source, root=root)
            self.assertIn(f"REEL_PROTECTED_SHARE_BUCKET={config['bucket']}", env.read_text())
            self.assertIn(f"REEL_PROTECTED_SHARE_FIRESTORE_DATABASE={config['firestoreDatabase']}", env.read_text())
            self.assertIs(json.loads(browser.read_text())["protectedShareUnlock"], True)
            rules = root / ".reel/firebase/storage.rules"
            self.assertIn("false /* __REQUIRE_SHARE_GRANT__ */", rules.read_text())
            self.assertNotIn("__ALLOW_PROTECTED_ROOM_PUBLISHING__", (root / ".reel/firebase/firestore.rules").read_text())
            config["protectedShareRules"] = True
            config.pop("legacyCreateOwnerHashes")
            source.write_text(json.dumps(config))
            with self.assertRaisesRegex(ValueError, "legacyCreateOwnerHashes"):
                render(source, root=root)
            config["legacyCreateOwnerHashes"] = {}
            source.write_text(json.dumps(config))
            render(source, root=root)
            self.assertNotIn("__REQUIRE_SHARE_GRANT__", rules.read_text())

    def test_older_public_uploads_only_during_protected_organization_rollout(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            for value in (True, "false", 1):
                source.write_text(json.dumps(config | {"allowOlderPublicUploads": value}))
                with self.assertRaisesRegex(ValueError, "allowOlderPublicUploads"):
                    render(source, root=root)

    def test_legacy_create_owner_hashes_render_only_into_rules(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        share = hashlib.sha256(b"syntheticshare0001").hexdigest()
        owner = hashlib.sha256(b"synthetic owner").hexdigest()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            source.write_text(json.dumps(config | {"legacyCreateOwnerHashes": {share: owner}}))
            render(source, root=root)
            for name in ("storage.rules", "firestore.rules"):
                rules = (root / ".reel/firebase" / name).read_text()
                self.assertIn(f'"{share}": "{owner}"', rules)
                self.assertNotIn("__LEGACY_CREATE_OWNER_HASHES__", rules)
            for name in ("web/organization.json", "desktop-windows/organization.json", ".reel/backend.env"):
                self.assertNotIn(share, (root / name).read_text())
                self.assertNotIn(owner, (root / name).read_text())
            for malformed in (None, [], {"syntheticshare0001": owner}, {share: "synthetic owner"}):
                with self.subTest(malformed=malformed), self.assertRaisesRegex(ValueError, "legacyCreateOwnerHashes"):
                    source.write_text(json.dumps(config | {"legacyCreateOwnerHashes": malformed}))
                    render(source, root=root)

    def test_second_organization_clients_rules_and_backend_match(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            config.update(allowedEmailDomain="research.second.example", projectID="demo-second", privateKey="test-only")
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            client = (root / "web/organization.json").read_text()
            for path in [".reel/organization.json", "desktop-windows/organization.json"]:
                self.assertEqual((root / path).read_text(), client)
            self.assertEqual(json.loads(client)["projectID"], "demo-second")
            self.assertNotIn("privateKey", client)
            env = (root / ".reel/backend.env").read_text()
            self.assertIn("REEL_ORGANIZATION_DOMAIN=research.second.example", env)
            self.assertIn("REEL_MEETING_ALLOWED_DOMAIN=research.second.example", env)
            self.assertIn("REEL_FIREBASE_PROJECT=demo-second", env)
            for name in ("storage.rules", "firestore.rules"):
                rules = (root / ".reel/firebase" / name).read_text()
                pattern = re.search(r"token.email.lower\(\).matches\('([^']+)'\)", rules)[1].replace("\\\\", "\\")
                self.assertTrue(re.fullmatch(pattern, "user@research.second.example"))
                for bad in ("a@researchXsecond.example", "a@org.example", "a@research.second.example.attacker", "x@y@research.second.example"):
                    self.assertIsNone(re.fullmatch(pattern, bad))
            self.assertEqual(json.loads((root / ".reel/firebase/cors.json").read_text())[0]["origin"], config["allowedOrigins"])

    def test_browser_only_install_does_not_require_optional_platforms_or_services(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            optional = ("googleClientID", "googleDesktopClientId", "meetingServiceURL", "deliveryServiceURL", "speechServiceURL")
            for key in optional:
                config.pop(key)
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            client = json.loads((root / "web/organization.json").read_text())
            self.assertEqual(client["projectID"], config["projectID"])
            self.assertEqual(client["allowedEmailDomain"], config["allowedEmailDomain"])
            self.assertEqual(client["googleClientID"], "")
            self.assertEqual(client["googleDesktopClientId"], "")
            for key in optional[2:]:
                self.assertEqual(client[key], "https://unconfigured.invalid")

    def test_public_signup_renders_google_account_rules_without_organization_integrations(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            for key in ("allowedEmailDomain", "deliveryServiceURL", "speechServiceURL",
                        "googleClientID", "googleDesktopClientId"):
                config.pop(key)
            config["accountAccess"] = "public"
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            web = json.loads((root / "web/organization.json").read_text())
            self.assertEqual(web["accountAccess"], "public")
            self.assertEqual(web["allowedEmailDomain"], "")
            backend = (root / ".reel/backend.env").read_text()
            self.assertIn("REEL_ACCOUNT_ACCESS=public", backend)
            self.assertNotIn("REEL_MEETING_ALLOWED_DOMAIN", backend)
            self.assertNotIn("REEL_CALENDAR_OAUTH_CALLBACK_ORIGIN", backend)
            self.assertNotIn("REEL_PUBLIC_STAGING", backend)
            for name in ("firestore.rules", "storage.rules"):
                rules = (root / ".reel/firebase" / name).read_text()
                self.assertIn("request.auth.token.firebase.sign_in_provider == 'google.com'", rules)
                self.assertNotIn("__ALLOW_LEGACY_WRITES__", rules)
            source.write_text(json.dumps(config | {"deliveryServiceURL": "https://delivery.example.org"}))
            with self.assertRaises(ValueError):
                render(source, root=root)

    def test_public_staging_renders_only_exact_project_origin_and_backend_uids(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        for key in ("allowedEmailDomain", "deliveryServiceURL", "speechServiceURL",
                    "googleClientID", "googleDesktopClientId"):
            config.pop(key)
        stage_origin = "https://preview.example"
        config.update(accountAccess="public", projectID="demo-reel", webBase=stage_origin,
                      viewerBase=stage_origin, allowedOrigins=[stage_origin],
                      meetingServiceURL="https://staging-api.example",
                      notesBaseURL=stage_origin + "/notetaker",
                      publicStagingUIDs=["first-tester", "second-tester"])
        options = {"staging_project": "demo-reel", "live_web_origin": "https://recorder.example"}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            source.write_text(json.dumps(config))
            with self.assertRaises(ValueError):
                render(source, root=root)
            render(source, root=root, **options)
            backend = (root / ".reel/backend.env").read_text()
            self.assertIn("REEL_PUBLIC_STAGING=1", backend)
            self.assertIn("REEL_PUBLIC_STAGING_UIDS=first-tester,second-tester", backend)
            self.assertIn("MEETING_SERVICE_URL=https://staging-api.example", backend)
            self.assertIn("REEL_ALLOWED_ORIGINS=https://preview.example", backend)
            self.assertIn("REEL_CALENDAR_OAUTH_REDIRECT_URI=https://staging-api.example/calendar/oauth/callback", backend)
            self.assertNotIn("REEL_CALENDAR_OAUTH_CALLBACK_ORIGIN", backend)
            self.assertNotIn("first-tester", (root / "web/organization.json").read_text())

        cases = [
            {"publicStagingUIDs": None}, {"publicStagingUIDs": []},
            {"publicStagingUIDs": ["first-tester", "*"]},
            {"projectID": "other-project"}, {"webBase": options["live_web_origin"]},
            {"allowedOrigins": [stage_origin, options["live_web_origin"]]},
            {"meetingServiceURL": ""}, {"notesBaseURL": options["live_web_origin"] + "/notetaker"},
        ]
        for override in cases:
            with self.subTest(override=override), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                source = root / "input.json"
                source.write_text(json.dumps(config | override))
                with self.assertRaises(ValueError):
                    render(source, root=root, **options)
                self.assertFalse((root / "web").exists())

    def test_public_staging_can_render_a_separate_exact_calendar_callback_origin(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        for key in ("allowedEmailDomain", "deliveryServiceURL", "speechServiceURL",
                    "googleClientID", "googleDesktopClientId"):
            config.pop(key)
        stage_origin = "https://preview.example"
        callback_origin = "https://oauth-gateway.example.net"
        config.update(accountAccess="public", projectID="demo-reel", webBase=stage_origin,
                      viewerBase=stage_origin, allowedOrigins=[stage_origin],
                      meetingServiceURL="https://staging-api.example",
                      notesBaseURL=stage_origin + "/notetaker",
                      publicStagingUIDs=["first-tester"],
                      calendarOAuthCallbackOrigin=callback_origin)
        options = {"staging_project": "demo-reel", "live_web_origin": "https://recorder.example"}
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root, **options)
            backend = (root / ".reel/backend.env").read_text()
            self.assertIn("MEETING_SERVICE_URL=https://staging-api.example", backend)
            self.assertIn("REEL_CALENDAR_OAUTH_CALLBACK_ORIGIN=https://oauth-gateway.example.net", backend)
            self.assertIn("REEL_CALENDAR_OAUTH_REDIRECT_URI=https://oauth-gateway.example.net/calendar/oauth/callback", backend)

        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            source.write_text(json.dumps(config))
            with self.assertRaises(ValueError):
                render(source, root=root)
            self.assertFalse((root / "web").exists())

        for bad_origin in ("http://oauth-gateway.example.net", "https://oauth-gateway.example.net/path",
                           "https://preview.example", "https://staging-api.example"):
            with self.subTest(bad_origin=bad_origin), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                source = root / "input.json"
                source.write_text(json.dumps(config | {"calendarOAuthCallbackOrigin": bad_origin}))
                with self.assertRaises(ValueError):
                    render(source, root=root, **options)
                self.assertFalse((root / "web").exists())

    def test_firebase_deployment_selects_configured_database_and_rule_paths(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            source = root / "input.json"
            source.write_text(json.dumps(config | {"firestoreDatabase": "team-notes"}))
            render(source, root=root)
            deployment = json.loads((root / "firebase.local.json").read_text())
            self.assertEqual(deployment["firestore"], [{"database": "team-notes", "rules": ".reel/firebase/firestore.rules"}])
            self.assertEqual(deployment["storage"], [{"target": "main", "rules": ".reel/firebase/storage.rules"}])

    def test_legacy_capture_redirect_keeps_an_original_origin_recovery_route(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        target = "https://team.example/record"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            default = json.loads((root / "firebase.local.json").read_text())["hosting"][0]
            self.assertNotIn("/record", {rule["source"] for rule in default["redirects"]})
            self.assertNotIn("/record-local", {rule["source"] for rule in default["rewrites"]})

            source.write_text(json.dumps(config | {"legacyCaptureRedirectURL": target}))
            render(source, root=root)
            routes = json.loads((root / "firebase.local.json").read_text())["hosting"][0]
            self.assertEqual(routes["redirects"][:2], [
                {"source": "/record", "destination": target, "type": 302},
                {"source": "/record.html", "destination": target, "type": 302},
            ])
            self.assertEqual(routes["redirects"][2:], default["redirects"])
            self.assertIn({"source": "/record-local", "destination": "/record.html"}, routes["rewrites"])
            self.assertNotIn("legacyCaptureRedirectURL", json.loads((root / "web/organization.json").read_text()))

            for invalid in (target.replace("https", "http"), config["webBase"] + "/record", "https://team.example/"):
                with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                    source.write_text(json.dumps(config | {"legacyCaptureRedirectURL": invalid}))
                    render(source, root=root)

    def test_legacy_share_redirect_requires_opt_in_and_distinct_origins(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        hosts = ["record.northwind.example", "record-alias.northwind.example"]
        canonical = {"viewerBase": "https://watch.northwind.example", "viewerPath": "recordings"}
        cases = [
            (canonical, False),
            ({"legacyViewerHosts": hosts}, False),
            (canonical | {"legacyViewerHosts": hosts}, True),
        ]
        for overrides, enabled in cases:
            with self.subTest(overrides=overrides), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                source = root / "input.json"
                source.write_text(json.dumps(config | overrides))
                render(source, root=root)
                deployment = json.loads((root / "firebase.local.json").read_text())
                rewrites = deployment["hosting"][0]["rewrites"]
                self.assertIn({"source": "/v/**", "destination": "/v-configured.html"}, rewrites)
                html = (root / "web/v-configured.html").read_text()
                self.assertIn(f'data-storage-bucket="{config["bucket"]}"', html)
                if not enabled:
                    self.assertIn('data-legacy-hosts="" data-canonical-base=""', html)
                if enabled:
                    self.assertIn(f'data-legacy-hosts="{" ".join(hosts)}"', html)
                    self.assertIn('data-canonical-base="https://watch.northwind.example/recordings/"', html)

    def test_legacy_share_redirect_rejects_malformed_hosts_and_canonical_host(self):
        config = json.loads((ROOT / "organization.example.json").read_text())
        config["viewerBase"] = "https://watch.northwind.example"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "input.json"
            for hosts in ["record.northwind.example", ['foo" onload="bad.example'], ["watch.northwind.example"]]:
                with self.subTest(hosts=hosts), self.assertRaisesRegex(ValueError, "legacyViewerHosts"):
                    source.write_text(json.dumps(config | {"legacyViewerHosts": hosts}))
                    render(source, root=root)

    def test_branded_team_workspace_receives_the_meeting_relay(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            config["notesBaseURL"] = "https://team.example/reel"
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            manifest = json.loads((root / ".reel/browser-extension/manifest.json").read_text())
            self.assertIn("https://team.example/notetaker*", manifest["content_scripts"][-1]["matches"])
            self.assertNotIn("https://team.example/*", manifest["host_permissions"])

    def test_extension_uses_the_branded_capture_path_and_exact_relay_origin(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            config = json.loads((ROOT / "organization.example.json").read_text())
            config["tabRecorderURL"] = "https://team.example/recorder/capture"
            config["notesBaseURL"] = "https://team.example/reel"
            source = root / "input.json"
            source.write_text(json.dumps(config))
            render(source, root=root)
            manifest = json.loads((root / ".reel/browser-extension/manifest.json").read_text())
            self.assertEqual(manifest["homepage_url"], config["tabRecorderURL"])
            routes = ["https://team.example/recorder/capture*", "https://team.example/notetaker*"]
            self.assertEqual(manifest["content_scripts"][-1]["matches"], routes)
            self.assertEqual(manifest["host_permissions"][-2:], routes)
            self.assertTrue(all(config["webBase"] not in match for match in manifest["host_permissions"]))

    def test_extension_manifest_targets_the_configured_web_host(self):
        extension = ROOT / "browser-extension"
        generic = json.loads((extension / "manifest.json").read_text())
        self.assertNotIn("homepage_url", generic)
        self.assertEqual(len(generic["content_scripts"]), 1)
        for web_base, match in (("https://recorder.second.example", "https://recorder.second.example/record*"),
                                ("http://localhost:5000", "http://localhost/record*")):
            with self.subTest(web_base=web_base), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                config = json.loads((ROOT / "organization.example.json").read_text())
                source = root / "input.json"
                source.write_text(json.dumps(config | {"webBase": web_base, "privateKey": "test-only"}))
                render(source, root=root)
                package = root / ".reel/browser-extension"
                manifest = json.loads((package / "manifest.json").read_text())
                self.assertEqual(manifest["homepage_url"], web_base)
                scope = hashlib.sha256(f'{config["projectID"]}\n{config["allowedEmailDomain"]}'.encode()).hexdigest()
                self.assertEqual(manifest["version_name"], f'{generic["version"]} ({scope})')
                self.assertEqual(manifest["host_permissions"], [*generic["host_permissions"], match, match.replace("/record*", "/notetaker*")])
                self.assertEqual(manifest["content_scripts"], [*generic["content_scripts"], {
                    "matches": [match, match.replace("/record*", "/notetaker*")], "js": ["organization.js", "reel-relay.js"], "run_at": "document_idle",
                }])
                self.assertEqual({path.name for path in package.iterdir()}, {
                    "manifest.json", "organization.js", "parser.js", "content.js", "background.js",
                    "reel-relay.js", "current-tab.js", "popup.html", "popup.js", "icon128.png",
                    "brand.css", "OpenSans-Variable.ttf", "OFL-OpenSans.txt", "Spectral-SemiBold.ttf", "OFL-Spectral.txt",
                })
                for path in package.iterdir():
                    if path.name != "manifest.json":
                        self.assertEqual(path.read_bytes(), (extension / path.name).read_bytes())
                self.assertNotIn("test-only", (package / "manifest.json").read_text())
                archive = root / f'web/downloads/reel-meeting-prompt-{generic["version"]}.zip'
                self.assertTrue(archive.is_file())
                with zipfile.ZipFile(archive) as bundle:
                    self.assertEqual(set(bundle.namelist()), {path.name for path in package.iterdir()})
                    self.assertEqual(json.loads(bundle.read("manifest.json")), manifest)

    def test_renderer_uses_utf8_with_a_windows_legacy_default_encoding(self):
        original_encoding = io.text_encoding
        def windows_encoding(encoding, stacklevel=2):
            return "cp1252" if encoding is None else original_encoding(encoding, stacklevel)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with patch("io.text_encoding", windows_encoding):
                render(ROOT / "organization.example.json", root=root)
            for name in ("background.js", "content.js", "parser.js", "reel-relay.js"):
                self.assertEqual((root / ".reel/browser-extension" / name).read_bytes(),
                                 (ROOT / "browser-extension" / name).read_bytes())

    def test_storage_bucket_names_need_not_be_dns_hostnames(self):
        for bucket in ("northwind-recordings", "northwind_recordings", "demo-reel.firebasestorage.app"):
            with self.subTest(bucket=bucket), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                config = json.loads((ROOT / "organization.example.json").read_text())
                source = root / "input.json"
                source.write_text(json.dumps(config | {"bucket": bucket}))
                render(source, root=root)
                self.assertEqual(json.loads((root / "web/organization.json").read_text())["bucket"], bucket)
        for bucket in ("ab", "Bad-Bucket", "bad/bucket", "192.168.0.1", "a" * 64):
            with self.subTest(bucket=bucket), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                config = json.loads((ROOT / "organization.example.json").read_text())
                source = root / "input.json"
                source.write_text(json.dumps(config | {"bucket": bucket}))
                with self.assertRaises(ValueError):
                    render(source, root=root)

    def test_invalid_policy_produces_no_deployment_files(self):
        for bad in ({"allowedEmailDomain": ".*"}, {"allowedEmailDomain": "bad.'example"}, {"allowedOrigins": ["*"]},
                    {"deliveryServiceURL": "http://api.second.example"}, {"apiKey": ""}):
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                config = json.loads((ROOT / "organization.example.json").read_text())
                source = root / "input.json"
                source.write_text(json.dumps(config | bad))
                with self.assertRaises(ValueError):
                    render(source, root=root)
                self.assertFalse((root / "web").exists())
