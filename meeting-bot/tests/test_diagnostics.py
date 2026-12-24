import os
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch
import worker
from worker import Run
from providers import observe

MEET_URL = 'https://meet.google.com/abc-defg-hij'


class DiagnosticsTests(unittest.IsolatedAsyncioTestCase):
    def test_failure_metadata_is_disabled_by_default(self):
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '0', 'BOT_FAILURE_LOCATION': '0'}):
            self.assertEqual(worker.failure_metadata(ValueError('private token')), {})

    def test_failure_metadata_reports_only_owned_location(self):
        namespace = {}
        source = str(Path(worker.__file__).parent / 'providers.py')
        exec(compile("def fail():\n raise ValueError('https://private.invalid/?token=DO_NOT_LOG')\n", source, 'exec'), namespace)
        try:
            namespace['fail']()
        except ValueError as error:
            with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
                result = worker.failure_metadata(error)
            with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '0', 'BOT_FAILURE_LOCATION': '1'}):
                self.assertEqual(worker.failure_metadata(error), result)
        self.assertEqual(result, {'exception_type': 'ValueError', 'failure_module': 'providers.py',
                                  'failure_function': 'fail', 'failure_line': 2})
        self.assertNotIn('DO_NOT_LOG', str(result))
        self.assertNotIn('private.invalid', str(result))
        self.assertNotIn(str(Path(worker.__file__).parent), str(result))

    def make_run(self, meeting_url=MEET_URL, provider='meet'):
        client = MagicMock()
        run = Run({'output_bucket': 'private-test', 'output_prefix': 'owner/execution/',
                   'meeting_url': meeting_url, 'provider': provider}, client)
        return run, client.bucket.return_value

    def make_page(self, url=MEET_URL):
        page = MagicMock(url=url)
        page.evaluate = AsyncMock(return_value='private visible text')
        page.screenshot = AsyncMock(return_value=b'private-image')
        return page

    async def test_disabled_never_reads_page_or_uploads(self):
        run, bucket = self.make_run()
        page = MagicMock()
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '0', 'BOT_FAILURE_LOCATION': '1'}):
            await run.diagnostic(page, 'navigation')
        page.evaluate.assert_not_called()
        page.screenshot.assert_not_called()
        bucket.blob.assert_not_called()

    async def test_enabled_uses_exact_private_prefix_and_fixed_stage(self):
        for provider, url in [('meet', MEET_URL),
                              ('teams', 'https://teams.microsoft.com/l/meetup-join/meeting/0'),
                              ('teams', 'https://teams.live.com/meet/123456789?context=private')]:
            with self.subTest(provider=provider, url=url):
                run, bucket = self.make_run(url, provider)
                page = self.make_page(url)
                with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
                    await run.diagnostic(page, 'waiting')
                self.assertEqual([call.args[0] for call in bucket.blob.call_args_list],
                                 ['owner/execution/debug/waiting.txt', 'owner/execution/debug/waiting.png'])
                self.assertIn('iframe, frame, ', page.locator.call_args.args[0])
                self.assertEqual(run.artifacts, {})

    async def test_unapproved_or_unverified_origin_never_reads_or_uploads(self):
        for expected, provider, actual in [
            (MEET_URL, 'meet', 'https://accounts.google.com/v3/signin/identifier'),
            (MEET_URL, 'meet', 'https://myaccount.google.com/'),
            (MEET_URL, 'meet', 'https://workspace.google.com/products/meet/'),
            (MEET_URL, 'meet', 'https://meet.google.com/signin'),
            (MEET_URL, 'meet', 'https://meet.google.com:444/abc-defg-hij'),
            (MEET_URL, 'meet', 'https://meet.google.com/xyz-abcd-efg'),
            ('https://teams.microsoft.com/meet/123456789', 'teams',
             'https://login.microsoftonline.com/verify'),
            ('https://teams.microsoft.com/meet/123456789', 'teams',
             'https://teams.live.com/meet/123456789'),
            ('https://app.zoom.us/wc/123456789/join', 'zoom',
             'https://other.zoom.us/wc/123456789/join'),
            (None, 'meet', MEET_URL),
            ('https://example.test/abc-defg-hij', 'meet', 'https://example.test/abc-defg-hij'),
            (MEET_URL, 'meet', 'https://[bad-url'),
            (MEET_URL, 'meet', None),
        ]:
            with self.subTest(expected=expected, provider=provider, actual=actual):
                run, bucket = self.make_run(expected, provider)
                page = self.make_page(actual)
                with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}), \
                     patch('providers.body_text', AsyncMock()) as body_text:
                    await run.diagnostic(page, 'failed')
                body_text.assert_not_awaited()
                page.evaluate.assert_not_awaited()
                page.screenshot.assert_not_awaited()
                bucket.blob.assert_not_called()

    async def test_verification_document_never_takes_screenshot_or_uploads(self):
        run, bucket = self.make_run()
        page = self.make_page()
        page.evaluate.return_value = None
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
            await run.diagnostic(page, 'failed')
        page.screenshot.assert_not_awaited()
        bucket.blob.assert_not_called()

    async def test_redirect_while_reading_text_never_takes_screenshot_or_uploads(self):
        run, bucket = self.make_run()
        page = self.make_page()

        async def redirect(*args):
            page.url = 'https://accounts.google.com/v3/signin/identifier'
            return 'private visible text'

        page.evaluate.side_effect = redirect
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
            await run.diagnostic(page, 'failed')
        page.screenshot.assert_not_awaited()
        bucket.blob.assert_not_called()

    async def test_round_trip_navigation_during_screenshot_discards_snapshot(self):
        run, bucket = self.make_run()
        page = self.make_page()

        async def screenshot(**kwargs):
            _, navigated = page.on.call_args.args
            navigated(page.main_frame)
            return b'private-image'

        page.screenshot.side_effect = screenshot
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
            await run.diagnostic(page, 'failed')
        page.remove_listener.assert_called_once_with(*page.on.call_args.args)
        bucket.blob.assert_not_called()

    async def test_invalid_stage_never_writes(self):
        run, bucket = self.make_run()
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
            await run.diagnostic(MagicMock(), '../../other-owner')
        bucket.blob.assert_not_called()

    async def test_failed_diagnostics_do_not_change_join_outcome(self):
        run, bucket = self.make_run()
        page = self.make_page()
        page.screenshot = AsyncMock(side_effect=RuntimeError('sensitive provider details'))
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}):
            await run.diagnostic(page, 'failed')
        bucket.blob.assert_called_once_with('owner/execution/debug/failed.txt')

    async def test_meet_refusal_is_reported_as_denied(self):
        for refusal in ["You can't join this video call", "You can’t join this video call"]:
            page = MagicMock()
            page.url = 'https://meet.google.com/abc-defg-hij'
            page.frames = []
            with patch('providers.body_text', AsyncMock(return_value=refusal)), patch('providers.visible', AsyncMock(return_value=False)):
                state = await observe(page, 'meet')
            with self.subTest(refusal=refusal):
                self.assertTrue(state['denied'])


if __name__ == '__main__':
    unittest.main()
