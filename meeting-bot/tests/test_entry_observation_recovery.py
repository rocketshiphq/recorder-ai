"""Entry recovery retries read-only observations, never entry actions."""
import itertools
import json
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import providers


IDLE = dict(denied=False, blocked=False, consent_gate=False, waiting=False, in_call=False)
JOINED = dict(IDLE, in_call=True)


class EntryObservationRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def run_entry(self, observations, *, timeout=10, provider='teams', join_not_before=None):
        self.now = 0
        self.page = MagicMock()
        self.page.url = ('https://meet.google.com/abc-defg-hij' if provider == 'meet'
                         else 'https://teams.microsoft.com/meet/123')
        self.page.goto = AsyncMock()

        async def wait(milliseconds):
            self.now += milliseconds / 1000

        self.page.wait_for_timeout = AsyncMock(side_effect=wait)
        self.callback = AsyncMock()
        self.observer = AsyncMock(side_effect=observations)
        self.click = AsyncMock(side_effect=[False, False, True])
        self.named_click = AsyncMock(return_value=True)
        with patch('providers.time.monotonic', side_effect=lambda: self.now), \
             patch('providers.observe', self.observer), \
             patch('providers.click_first', self.click), \
             patch('providers.click_named_button', self.named_click), \
             patch('providers.fill_first', AsyncMock()):
            await providers.prepare_and_join(self.page, {
                'provider': provider, 'meeting_url': self.page.url,
                'display_name': 'Test Bot', 'admission_timeout_seconds': timeout,
            }, self.callback, lambda: False, join_not_before=join_not_before)

    def transient(self, message='Execution context was destroyed, most likely because of a navigation'):
        # Also exercises pure-unit fallback when Playwright is not installed.
        return providers.PlaywrightError(message)

    async def test_transient_after_join_preserves_single_navigation_and_join(self):
        await self.run_entry([IDLE, self.transient(), JOINED, JOINED])
        self.page.goto.assert_awaited_once()
        self.assertEqual(self.click.await_count, 3)
        self.assertEqual([call.args for call in self.callback.await_args_list],
                         [('requesting_entry',), ('joined',)])

    async def test_transient_before_actions_does_not_click(self):
        await self.run_entry([self.transient(), JOINED, JOINED])
        self.page.goto.assert_awaited_once()
        self.click.assert_not_awaited()

    async def test_confirmation_observation_also_recovers(self):
        await self.run_entry([JOINED, self.transient('Frame was detached'), JOINED])
        self.page.goto.assert_awaited_once()
        self.click.assert_not_awaited()
        self.assertEqual(self.callback.await_args_list[-1].args, ('joined',))

    async def test_other_recognized_context_errors_recover(self):
        for message in ['Cannot find context with specified id',
                        'Execution context is not available in detached frame']:
            with self.subTest(message=message):
                await self.run_entry([self.transient(message), JOINED, JOINED])
            self.click.assert_not_awaited()

    async def test_meet_prejoin_read_errors_recover_while_holding_for_start(self):
        for error in [self.transient('Frame has been detached'), self.transient('Frame got detached'),
                      providers.PlaywrightTimeoutError('read timed out')]:
            with self.subTest(error=error):
                with self.assertRaisesRegex(RuntimeError, '^human_action_required$'):
                    await self.run_entry([error, IDLE, dict(IDLE, consent_gate=True)],
                                         provider='meet', join_not_before=60)
                self.assertEqual(self.now, 2)
                self.page.goto.assert_awaited_once()
                self.click.assert_not_awaited()
                self.named_click.assert_not_awaited()
                self.callback.assert_awaited_once_with('requesting_entry')

    async def test_meet_persistent_read_timeout_respects_original_admission_window(self):
        with self.assertRaisesRegex(RuntimeError, '^join_not_available$'):
            await self.run_entry(providers.PlaywrightTimeoutError('read timed out'), timeout=2.5,
                                 provider='meet', join_not_before=60)
        self.assertEqual(self.now, 2.5)
        self.page.goto.assert_awaited_once()
        self.click.assert_not_awaited()
        self.named_click.assert_not_awaited()

    async def test_meet_observation_retains_known_denial_or_gate_when_later_read_fails(self):
        page = MagicMock(url='https://meet.google.com/abc-defg-hij', frames=[])
        error = self.transient('Frame has been detached')
        for text, gate, expected in [('Your request to join was denied', False, 'denied'),
                                      ('Sign in to join', False, 'blocked'),
                                      ('Ready to join?', True, 'consent_gate')]:
            with self.subTest(text=text, gate=gate), \
                 patch('providers.body_text', AsyncMock(return_value=text)), \
                 patch('providers.notes_consent_gate', AsyncMock(return_value=gate)), \
                 patch('providers.visible', AsyncMock(side_effect=([False, error] if gate else error))):
                state = await providers.observe(page, 'meet', True)
                self.assertTrue(state[expected])
                self.assertFalse(state['in_call'])
                if expected == 'denied':
                    self.assertEqual(state['entry_denial_kind'], 'terminal')

    async def test_meet_observation_propagates_recoverable_read_errors_only_during_entry(self):
        page = MagicMock(url='https://meet.google.com/abc-defg-hij')
        frame = MagicMock()
        page.frames = [frame]
        body = frame.locator.return_value
        body.evaluate = AsyncMock(side_effect=self.transient())
        with self.assertRaises(providers.PlaywrightError):
            await providers.observe(page, 'meet', True)
        with patch('providers.visible', AsyncMock(return_value=True)), \
             patch('providers.notes_consent_gate', AsyncMock(return_value=False)):
            self.assertTrue((await providers.observe(page, 'meet'))['in_call'])
        for failing_helper in ['visible', 'notes_consent_gate']:
            visible = AsyncMock(return_value=False)
            consent = AsyncMock(return_value=False)
            (visible if failing_helper == 'visible' else consent).side_effect = self.transient('Frame has been detached')
            with self.subTest(helper=failing_helper), \
                 patch('providers.body_text', AsyncMock(return_value='Ready to join?')), \
                 patch('providers.visible', visible), patch('providers.notes_consent_gate', consent):
                with self.assertRaises(providers.PlaywrightError):
                    await providers.observe(page, 'meet', True)

    async def test_qa_retry_log_contains_only_fixed_metadata(self):
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '1'}), patch('builtins.print') as printed:
            await self.run_entry([self.transient('Execution context was destroyed: private meeting URL'),
                                  JOINED, JOINED])
        printed.assert_called_once()
        self.assertEqual(json.loads(printed.call_args.args[0]), {
            'status': 'join_observation_retry', 'detail': 'navigation_in_progress'})
        self.assertNotIn('private', printed.call_args.args[0])

    async def test_retry_log_is_disabled_outside_qa(self):
        with patch.dict(os.environ, {'BOT_DIAGNOSTICS': '0'}), patch('builtins.print') as printed:
            await self.run_entry([self.transient(), JOINED, JOINED])
        printed.assert_not_called()

    async def test_policy_denial_block_and_consent_remain_terminal(self):
        for flag, outcome in [('denied', 'denied'), ('blocked', 'human_action_required'),
                              ('consent_gate', 'human_action_required')]:
            with self.subTest(flag=flag), self.assertRaisesRegex(RuntimeError, '^' + outcome + '$'):
                await self.run_entry([self.transient(), dict(IDLE, **{flag: True})])
            self.click.assert_not_awaited()
            self.assertEqual(self.callback.await_count, 1)

    async def test_confirmation_denial_block_and_consent_remain_terminal(self):
        for flag, outcome in [('denied', 'denied'), ('blocked', 'human_action_required'),
                              ('consent_gate', 'human_action_required')]:
            with self.subTest(flag=flag), self.assertRaisesRegex(RuntimeError, '^' + outcome + '$'):
                await self.run_entry([JOINED, self.transient(), dict(IDLE, **{flag: True})])
            self.click.assert_not_awaited()
            self.assertEqual(self.callback.await_count, 1)

    async def test_unrelated_playwright_error_propagates(self):
        error = self.transient('Unexpected token while parsing selector')
        with self.assertRaises(type(error)) as caught:
            await self.run_entry([error])
        self.assertIs(caught.exception, error)
        self.page.wait_for_timeout.assert_not_awaited()

    async def test_non_playwright_navigation_error_propagates(self):
        error = RuntimeError('Execution context was destroyed')
        with self.assertRaises(RuntimeError) as caught:
            await self.run_entry([error])
        self.assertIs(caught.exception, error)
        self.page.wait_for_timeout.assert_not_awaited()

    async def test_other_provider_navigation_error_propagates(self):
        error = self.transient()
        with self.assertRaises(type(error)) as caught:
            await self.run_entry([error], provider='zoom')
        self.assertIs(caught.exception, error)
        self.page.wait_for_timeout.assert_not_awaited()

    async def test_persistent_transient_respects_existing_deadline(self):
        with self.assertRaisesRegex(RuntimeError, '^join_not_available$'):
            await self.run_entry(self.transient(), timeout=2.5)
        self.assertEqual(self.now, 2.5)
        self.assertLessEqual(self.observer.await_count, 4)
        self.page.goto.assert_awaited_once()
        self.click.assert_not_awaited()

    async def test_confirmation_retry_cannot_admit_after_deadline(self):
        with self.assertRaisesRegex(RuntimeError, '^join_not_available$'):
            await self.run_entry([JOINED, self.transient(), JOINED], timeout=1.5)
        self.assertEqual(self.now, 1.5)
        self.assertEqual(self.callback.await_count, 1)

    async def test_persistent_error_after_join_preserves_timeout_status(self):
        observations = iter([IDLE, dict(IDLE, waiting=True)])

        async def observe(*args):
            try:
                return next(observations)
            except StopIteration:
                raise self.transient()

        with self.assertRaisesRegex(RuntimeError, '^admission_timeout$'):
            await self.run_entry(observe, timeout=3.5)
        self.assertEqual(self.now, 3.5)
        self.assertEqual(self.click.await_count, 3)
        self.assertEqual([call.args for call in self.callback.await_args_list],
                         [('requesting_entry',), ('awaiting_admission',)])


class MeetAdmissionRaceTests(unittest.IsolatedAsyncioTestCase):
    request_denied = dict(IDLE, denied=True, entry_denial_kind='request')
    terminal_denial = dict(IDLE, denied=True, entry_denial_kind='terminal')

    async def run_meet(self, observations, *, timeout=20, authorization_error=None, authorized=True,
                       redirect=False):
        self.now = 0
        self.page = MagicMock(url='https://meet.google.com/abc-defg-hij')
        self.page.goto = AsyncMock()
        self.callback = AsyncMock()
        self.authorize = AsyncMock(side_effect=[None, None, authorization_error] if authorization_error else None)

        async def wait(milliseconds):
            self.now += milliseconds / 1000
            if redirect and self.now >= 2:
                self.page.url = 'https://meet.google.com/xyz-abcd-efg'

        self.page.wait_for_timeout = AsyncMock(side_effect=wait)

        async def click(*args, before_click=None):
            if before_click:
                await before_click()
            return True

        self.click = AsyncMock(side_effect=click)
        self.observer = AsyncMock(side_effect=observations)
        with patch('providers.time.monotonic', side_effect=lambda: self.now), \
             patch('providers.observe', self.observer), \
             patch('providers.click_named_button', self.click), \
             patch('providers.click_first', AsyncMock(return_value=False)), \
             patch('providers.fill_first', AsyncMock(return_value=False)):
            await providers.prepare_and_join(self.page, {
                'provider': 'meet', 'meeting_url': self.page.url,
                'display_name': 'Test Bot', 'admission_timeout_seconds': timeout,
            }, self.callback, lambda: False, authenticated_google=True,
                authorize_entry=self.authorize if authorized else None)

    def assert_single_request(self):
        self.page.goto.assert_awaited_once()
        self.click.assert_awaited_once()

    async def test_denied_request_can_be_admitted_without_clicking_again(self):
        await self.run_meet([IDLE, self.request_denied, self.request_denied, JOINED, JOINED])
        self.assert_single_request()
        self.assertEqual(self.authorize.await_count, 3)
        self.assertEqual([call.args for call in self.callback.await_args_list], [('requesting_entry',), ('joined',)])

    async def test_lobby_denial_then_admission_keeps_original_lobby_request(self):
        await self.run_meet([IDLE, dict(IDLE, waiting=True), self.request_denied, JOINED, JOINED])
        self.assert_single_request()
        self.assertEqual(self.authorize.await_count, 4)
        self.assertEqual([call.args for call in self.callback.await_args_list],
                         [('requesting_entry',), ('awaiting_admission',), ('joined',)])

    async def test_denial_during_first_admission_confirmation_is_observed_passively(self):
        await self.run_meet([IDLE, JOINED, self.request_denied, JOINED, JOINED])
        self.assert_single_request()
        self.assertEqual(self.authorize.await_count, 3)
        self.assertEqual(self.callback.await_args_list[-1].args, ('joined',))

    async def test_only_consecutive_clean_admission_readings_count(self):
        ambiguous = dict(JOINED, waiting=True)
        await self.run_meet([IDLE, self.request_denied, JOINED, ambiguous, JOINED, JOINED])
        self.assert_single_request()
        self.assertEqual(self.observer.await_count, 6)
        self.assertEqual(self.authorize.await_count, 3)

    async def test_stable_denial_cannot_restart_the_grace_period(self):
        with self.assertRaisesRegex(RuntimeError, '^denied$'):
            await self.run_meet(itertools.chain([IDLE], itertools.repeat(self.request_denied)))
        self.assert_single_request()
        self.assertEqual(self.now, 6)
        self.assertEqual(self.authorize.await_count, 2)
        self.callback.assert_awaited_once_with('requesting_entry')

    async def test_grace_preserves_the_original_deadline(self):
        with self.assertRaisesRegex(RuntimeError, '^denied$'):
            await self.run_meet([IDLE, self.request_denied, JOINED], timeout=2.5)
        self.assert_single_request()
        self.assertEqual(self.now, 2.5)
        self.assertEqual(self.authorize.await_count, 2)
        self.callback.assert_awaited_once_with('requesting_entry')

    async def test_denial_before_click_and_without_authorizer_remains_terminal(self):
        with self.assertRaisesRegex(RuntimeError, '^denied$'):
            await self.run_meet([self.request_denied, JOINED, JOINED])
        self.click.assert_not_awaited()
        self.assertEqual(self.authorize.await_count, 1)
        with self.assertRaisesRegex(RuntimeError, '^denied$'):
            await self.run_meet([IDLE, self.request_denied, JOINED, JOINED], authorized=False)
        self.assert_single_request()
        self.authorize.assert_not_awaited()
        self.callback.assert_awaited_once_with('requesting_entry')

    async def test_removal_hard_denial_and_consent_gates_stop_grace_immediately(self):
        for terminal, result in [
            (dict(JOINED, entry_denial_kind='terminal'), 'denied'),
            (self.terminal_denial, 'denied'),
            (dict(JOINED, consent_gate=True), 'human_action_required'),
            (dict(JOINED, blocked=True, block_reason='provider_automation_blocked'), 'provider_automation_blocked'),
        ]:
            with self.subTest(terminal=terminal), self.assertRaisesRegex(RuntimeError, '^' + result + '$'):
                await self.run_meet([IDLE, self.request_denied, terminal, JOINED, JOINED])
            self.assert_single_request()
            self.assertEqual(self.now, 2)
            self.assertEqual(self.authorize.await_count, 2)
            self.callback.assert_awaited_once_with('requesting_entry')

    async def test_revocation_after_admission_prevents_recording(self):
        with self.assertRaisesRegex(RuntimeError, '^entry_authorization_failed$'):
            await self.run_meet([IDLE, self.request_denied, JOINED, JOINED],
                                authorization_error=RuntimeError('entry_authorization_failed'))
        self.assert_single_request()
        self.assertEqual(self.authorize.await_count, 3)
        self.callback.assert_awaited_once_with('requesting_entry')

    async def test_redirect_cannot_admit_a_different_room(self):
        with self.assertRaisesRegex(RuntimeError, '^denied$'):
            await self.run_meet([IDLE, self.request_denied, JOINED, JOINED], redirect=True)
        self.assert_single_request()
        self.assertEqual(self.authorize.await_count, 2)
        self.callback.assert_awaited_once_with('requesting_entry')

    async def test_meet_refusal_classification_preserves_hard_denials_and_removal(self):
        page = MagicMock(url='https://meet.google.com/abc-defg-hij', frames=[])
        for text, expected in [
            ('Your request to join was denied', 'request'),
            ('You can’t join this video call', 'request'),
            ('Meeting link expired', 'terminal'),
            ("You've been removed from the meeting", 'terminal'),
            ('Meeting has ended', 'terminal'),
            ('Your request to join was denied. You were removed from this meeting.', 'terminal'),
        ]:
            with self.subTest(text=text), patch('providers.body_text', AsyncMock(return_value=text)), \
                 patch('providers.visible', AsyncMock(return_value=False)):
                state = await providers.observe(page, 'meet')
                self.assertEqual(state['entry_denial_kind'], expected)


if __name__ == '__main__':
    unittest.main()
