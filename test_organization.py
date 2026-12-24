import os
import unittest
from unittest.mock import patch

from reel_organization import (
    firebase_project,
    is_internal_email,
    notes_base_url,
    organization_domain,
    trusted_origins,
)


class OrganizationConfigurationTests(unittest.TestCase):
    def test_another_organization_uses_its_exact_configured_domain(self):
        with patch.dict(os.environ, {"REEL_ORGANIZATION_DOMAIN": "Acme.Example"}, clear=True):
            self.assertEqual(organization_domain(), "acme.example")
            self.assertTrue(is_internal_email("Nina@Acme.Example"))
            for address in ("nina@northwind.example", "nina@acme.example.evil",
                            "nina@sub.acme.example", "nina@notacme.example",
                            "nina@@acme.example", "nina\r\nBcc: outsider@acme.example"):
                with self.subTest(address=address):
                    self.assertFalse(is_internal_email(address))

    def test_absent_or_invalid_domain_never_grants_membership(self):
        for domain in (None, "", "*", "*.acme.example", "https://acme.example",
                       "owner@acme.example", "acme.example,evil.example", "acme.example:443"):
            with self.subTest(domain=domain), patch.dict(os.environ, {}, clear=True):
                if domain is not None:
                    os.environ["REEL_ORGANIZATION_DOMAIN"] = domain
                self.assertEqual(organization_domain(), "")
                self.assertFalse(is_internal_email("owner@acme.example"))
                self.assertFalse(is_internal_email("owner@northwind.example"))
                self.assertFalse(is_internal_email("owner@"))

    def test_firebase_project_is_deployment_configuration(self):
        with patch.dict(os.environ, {"REEL_FIREBASE_PROJECT": "reel-acme"}, clear=True):
            self.assertEqual(firebase_project(), "reel-acme")
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(firebase_project(), "")

    def test_browser_origins_are_explicit_and_exact(self):
        with patch.dict(os.environ, {"REEL_ALLOWED_ORIGINS":
                "https://reel.acme.example,http://localhost:8080,*,https://*.acme.example,https://bad.example/path"}, clear=True):
            self.assertEqual(trusted_origins(), frozenset({"https://reel.acme.example", "http://localhost:8080"}))
            self.assertNotIn("https://reel.acme.example.evil", trusted_origins())
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(trusted_origins(), frozenset())

    def test_participant_notes_url_is_configured_and_does_not_expose_credentials(self):
        with patch.dict(os.environ, {"REEL_NOTES_BASE_URL": "https://notes.acme.example/reel/"}, clear=True):
            self.assertEqual(notes_base_url(), "https://notes.acme.example/reel")
        for value in ("", "javascript:alert(1)", "https://user:pass@notes.acme.example/reel",
                      "https://notes.acme.example/reel?token=private", "https://notes.acme.example/reel#private",
                      "https://not a host/reel"):
            with self.subTest(value=value), patch.dict(os.environ, {"REEL_NOTES_BASE_URL": value}, clear=True):
                self.assertEqual(notes_base_url(), "")


class TeamSessionTests(unittest.TestCase):
    @patch.dict(os.environ, {"REEL_FIREBASE_WEB_API_KEY": "demo-key"}, clear=True)
    @patch("requests.post")
    def test_account_lookup_is_bound_to_project_and_identity(self, post):
        from reel_organization import require_current_team_session
        claims = dict(iss="https://securetoken.google.com/demo-reel", aud="demo-reel", sub="uid",
                      auth_time=100, email="member@example.com", email_verified=True)
        account = dict(localId="uid", validSince="100", emailVerified=True, email=claims["email"])
        post.return_value.status_code = 200
        post.return_value.json.return_value = {"users": [account]}
        require_current_team_session("demo-reel", claims, "demo-token")
        post.assert_called_once_with(
            "https://identitytoolkit.googleapis.com/v1/accounts:lookup",
            headers={"X-Goog-Api-Key": "demo-key"}, json={"idToken": "demo-token"}, timeout=5, allow_redirects=False)
        for changes in (dict(disabled=True), dict(localId="different"), dict(emailVerified=False),
                        dict(validSince=None), dict(validSince="101"), dict(email="changed@example.com")):
            post.return_value.json.return_value = {"users": [dict(account, **changes)]}
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                require_current_team_session("demo-reel", claims, "demo-token")
        for users in ([], [account, account]):
            post.return_value.json.return_value = {"users": users}
            with self.assertRaises(ValueError):
                require_current_team_session("demo-reel", claims, "demo-token")
        post.return_value.status_code = 403
        with self.assertRaises(ValueError):
            require_current_team_session("demo-reel", claims, "demo-token")
        post.reset_mock()
        with patch.dict(os.environ, {}, clear=True), self.assertRaises(ValueError):
            require_current_team_session("demo-reel", claims, "demo-token")
        for changes in (dict(auth_time=None), dict(auth_time=True), dict(firebase={"tenant": "other"})):
            with self.assertRaises(ValueError):
                require_current_team_session("demo-reel", dict(claims, **changes), "demo-token")
        with patch.dict(os.environ, {"REEL_ACCOUNT_ACCESS": "public"}):
            require_current_team_session("demo-reel", claims, "demo-token")
        post.assert_not_called()


if __name__ == "__main__":
    unittest.main()
