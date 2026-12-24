import sys
import types
import unittest
import json
import os
from tempfile import TemporaryDirectory
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch
import providers
import worker
from google_auth import lock_local_profile


class BrowserLifetimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_meet_uses_configured_bot_state_before_joining(self):
        await self.execute_with_configured_bot_state()

    async def test_failed_google_preflight_logs_stage_without_snapshot_or_provider_entry(self):
        await self.execute_with_configured_bot_state(preflight_url="https://meet.google.com/abc-defg-hij")

    async def test_meet_uses_same_host_chrome_profile_before_joining(self):
        await self.execute_with_configured_bot_state(local_profile=True)

    async def test_same_host_profile_stops_before_meet_if_sign_in_is_required(self):
        await self.execute_with_configured_bot_state(
            local_profile=True, preflight_url="https://accounts.google.com/v3/signin/identifier")

    async def test_same_host_profile_recovers_before_provider_entry(self):
        await self.execute_with_configured_bot_state(local_profile=True, retry_navigation=True)

    async def test_standby_gets_only_unclaimed_sign_in_failure_before_entry(self):
        await self.execute_with_configured_bot_state(local_profile=True, defer=True,
            preflight_url="https://accounts.google.com/v3/signin/identifier")

    async def test_verified_primary_claims_before_join_and_never_hands_off_denial(self):
        await self.execute_with_configured_bot_state(local_profile=True, defer=True)

    async def test_lost_handoff_response_leaves_marker_unclaimed_for_retry(self):
        await self.execute_with_configured_bot_state(local_profile=True, defer=True, lost_response=True,
            preflight_url="https://accounts.google.com/v3/signin/identifier")

    async def test_peer_claim_blocks_navigation_and_status_callbacks(self):
        await self.execute_with_configured_bot_state(local_profile=True, defer=True, peer=True)

    async def execute_with_configured_bot_state(self, *, preflight_url=None, local_profile=False,
                                                retry_navigation=False, defer=False, peer=False, lost_response=False):
        state = {'cookies': [{'name': 'SID', 'value': 'synthetic-test-only', 'domain': '.google.com',
                             'path': '/', 'expires': 2_000_000_000, 'httpOnly': True,
                             'secure': True, 'sameSite': 'None'}], 'origins': []}
        document = {'schema_version': 1, 'account_email': 'reel-notetaker@northwind.example',
                    'storage_state': state}
        blob = MagicMock(size=len(json.dumps(document)), generation=7)
        blob.download_as_bytes.return_value = json.dumps(document).encode()
        client = MagicMock()
        client.bucket.return_value.blob.return_value = blob
        page, context, browser, playwright = [MagicMock() for _ in range(4)]
        # A preflight failure can land on any URL, even a meeting-looking page.
        page.url = preflight_url or 'https://myaccount.google.com/'
        page.goto = AsyncMock(side_effect=[TimeoutError('private URL'), None] if retry_navigation else None)
        page.wait_for_selector = AsyncMock()
        account = MagicMock()
        account.get_attribute = AsyncMock(return_value='Google Account: Reel Notetaker (reel-notetaker@northwind.example)')
        account.is_visible = AsyncMock(return_value=True)
        page.locator.return_value.all = AsyncMock(return_value=[account])
        context.new_page = AsyncMock(return_value=page)
        context.close = AsyncMock()
        browser.new_context = AsyncMock(return_value=context)
        browser.close = AsyncMock()
        playwright.chromium.launch = AsyncMock(return_value=browser)
        playwright.chromium.launch_persistent_context = AsyncMock(return_value=context)

        class Manager:
            async def __aenter__(self): return playwright
            async def __aexit__(self, *args): pass

        api = types.ModuleType('playwright.async_api')
        api.async_playwright, api.TimeoutError = Manager, TimeoutError
        package = types.ModuleType('playwright'); package.async_api = api
        run = types.SimpleNamespace(p={'execution_id': 'test-execution', 'provider': 'meet',
                                      'meeting_url': 'https://meet.google.com/abc-defg-hij'},
            client=client, artifacts={}, diagnostic=AsyncMock(), callback=AsyncMock())
        if defer:
            run.p['gce_pilot'] = True
            run.defer_claim = True
            run.claimed = False
            run.authorize_entry = AsyncMock(side_effect=[True, RuntimeError('entry_authorization_failed')]
                                             if lost_response else None, return_value=True)

            def claim():
                self.assertEqual(page.goto.await_count, 1)
                self.assertEqual(join.await_count, 0)
                run.claimed = not peer
                return run.claimed

            run.claim = MagicMock(side_effect=claim)
        config = {'BOT_GOOGLE_AUTH_STATE_URI': 'gs://private-bucket/reel-bot-auth/google/state.json',
                  'BOT_GOOGLE_ACCOUNT_EMAIL': 'reel-notetaker@northwind.example'}
        if local_profile:
            profile = self.enterContext(TemporaryDirectory())
            config.update(BOT_GOOGLE_CHROME_PROFILE_DIR=profile, BOT_GOOGLE_AUTH_STATE_URI='', DISPLAY=':90')
            profile_lock_errors = []

            async def close_profile():
                try:
                    os.close(lock_local_profile(profile, config['BOT_GOOGLE_ACCOUNT_EMAIL']))
                except RuntimeError as error:
                    profile_lock_errors.append(str(error))

            context.close.side_effect = close_profile
        else:
            config['BOT_GOOGLE_CHROME_PROFILE_DIR'] = ''
        with patch.dict(sys.modules, {'playwright': package, 'playwright.async_api': api}), \
             patch.dict(os.environ, config), patch('worker.start_media', return_value=None), \
             patch('worker.stop_process'), patch('builtins.print') as printed, \
             patch('providers.prepare_and_join', AsyncMock(side_effect=RuntimeError('denied'))) as join:
            result = await worker.execute(run, Path('/unused'))
        if defer and (preflight_url or peer):
            run.callback.assert_not_awaited()
            join.assert_not_awaited()
            context.close.assert_awaited_once()
            if peer:
                self.assertEqual(result, 0)
                run.authorize_entry.assert_awaited_once_with()
            else:
                self.assertEqual(result, 1 if lost_response else worker.AUTH_HANDOFF)
                run.claim.assert_not_called()
                run.authorize_entry.assert_awaited_with(handoff=True)
            return
        if defer:
            run.claim.assert_called_once()
            run.authorize_entry.assert_awaited_once_with()
            run.callback.assert_awaited_once_with('failed', detail='denied', artifacts={})
        self.assertEqual(result, 1)
        if local_profile:
            launch = playwright.chromium.launch_persistent_context
            launch.assert_awaited_once()
            self.assertEqual(launch.await_args.args, (profile,))
            options = launch.await_args.kwargs
            self.assertEqual(options['channel'], 'chrome')
            self.assertTrue(options['chromium_sandbox'])
            self.assertNotIn('--no-sandbox', options['args'])
            self.assertIn('--password-store=basic', options['ignore_default_args'])
            self.assertNotIn('--password-store=basic', options['args'])
            self.assertEqual(options['env']['DISPLAY'], ':99')
            self.assertNotIn('storage_state', options)
            playwright.chromium.launch.assert_not_awaited()
            context.close.assert_awaited_once()
            client.bucket.assert_not_called()
            self.assertEqual(profile_lock_errors, ['google_auth_profile_unavailable'])
            os.close(lock_local_profile(profile, config['BOT_GOOGLE_ACCOUNT_EMAIL']))
        else:
            self.assertEqual(browser.new_context.await_args.kwargs.get('storage_state'), state)
            blob.download_as_bytes.assert_called_once_with(if_generation_match=7, timeout=30)
        if preflight_url:
            run.diagnostic.assert_not_awaited()
            join.assert_not_awaited()
            detail = 'google_auth_sign_in_required' if local_profile else 'google_auth_unexpected_page'
            run.callback.assert_awaited_once_with('failed', detail=detail, artifacts={})
            logged = json.loads(printed.call_args.args[0])
            self.assertEqual(logged['stage'], 'google_auth')
            self.assertEqual(logged['detail'], 'human_action_required')
            self.assertEqual(logged['auth_code'], detail)
        else:
            join.assert_awaited_once()
            self.assertTrue(join.await_args.kwargs.get('authenticated_google'))
        self.assertEqual(page.goto.await_count, 2 if retry_navigation else 1)

    async def test_navigation_timeout_inspects_same_live_page_without_renavigation(self):
        page = MagicMock()
        page.url = 'https://workspace.google.com/products/meet/'
        page.goto = AsyncMock(side_effect=providers.PlaywrightTimeoutError('sensitive provider error'))
        callback, diagnostic = AsyncMock(), AsyncMock()
        with self.assertRaisesRegex(RuntimeError, '^join_page_unavailable$'):
            await providers.prepare_and_join(page, {
                'provider': 'meet', 'meeting_url': 'https://meet.google.com/meet/abc-defg-hij',
                'admission_timeout_seconds': 300}, callback, lambda: False, diagnostic)
        page.goto.assert_awaited_once()
        self.assertEqual(page.goto.await_args.kwargs['wait_until'], 'commit')
        diagnostic.assert_awaited_once_with(page, 'navigation')
        callback.assert_awaited_once_with('requesting_entry')

    async def test_failed_snapshot_precedes_playwright_context_exit(self):
        exited = False
        page = MagicMock()
        browser = MagicMock()
        context = MagicMock()
        context.new_page = AsyncMock(return_value=page)
        browser.new_context = AsyncMock(return_value=context)
        browser.close = AsyncMock()
        playwright = MagicMock()
        playwright.chromium.launch = AsyncMock(return_value=browser)

        class Manager:
            async def __aenter__(self):
                return playwright
            async def __aexit__(self, *args):
                nonlocal exited
                exited = True

        async def diagnostic(actual_page, stage):
            self.assertFalse(exited, 'diagnostic ran after browser lifetime ended')
            self.assertIs(actual_page, page)
            self.assertEqual(stage, 'failed')

        run = types.SimpleNamespace(p={'execution_id': 'test-execution'}, artifacts={},
                                    diagnostic=AsyncMock(side_effect=diagnostic), callback=AsyncMock())
        api = types.ModuleType('playwright.async_api')
        api.async_playwright = Manager
        api.TimeoutError = TimeoutError
        package = types.ModuleType('playwright')
        package.async_api = api
        with patch.dict(sys.modules, {'playwright': package, 'playwright.async_api': api}), \
             patch('worker.start_media', return_value=None), patch('worker.stop_process'), \
             patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}), patch('builtins.print') as printed, \
             patch('providers.prepare_and_join', AsyncMock(side_effect=RuntimeError('denied'))):
            result = await worker.execute(run, Path('/unused'))
        self.assertTrue(exited)
        self.assertEqual(result, 1)
        run.diagnostic.assert_awaited_once()
        run.callback.assert_awaited_once_with('failed', detail='denied', artifacts={})
        logged = json.loads(printed.call_args.args[0])
        self.assertEqual(logged['detail'], 'denied')
        self.assertEqual(logged['exception_type'], 'RuntimeError')
        self.assertEqual(logged['failure_module'], 'worker.py')
        self.assertEqual(logged['failure_function'], 'execute')
        self.assertIsInstance(logged['failure_line'], int)


if __name__ == '__main__':
    unittest.main()
