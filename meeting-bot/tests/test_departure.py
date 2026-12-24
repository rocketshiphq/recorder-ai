"""The recorder arrives at the start and leaves with the people, not the calendar."""
import array
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import providers
import worker

IDLE = dict(denied=False, blocked=False, consent_gate=False, waiting=False, in_call=False)
IN_CALL = dict(IDLE, in_call=True)


class MonitorDepartureTests(unittest.IsolatedAsyncioTestCase):
    async def watch(self, timeline, *, end=None, duration=7200, provider='meet', report_silence=None, state_at=None, room=None):
        """timeline(now) -> (participants, silent_seconds); returns (reason, seconds watched)."""
        self.now = 0
        page = MagicMock()

        async def wait(milliseconds):
            self.now += milliseconds / 1000

        page.wait_for_timeout = AsyncMock(side_effect=wait)
        ffmpeg = MagicMock()
        ffmpeg.poll.return_value = None
        with patch('providers.time.monotonic', side_effect=lambda: self.now), \
             patch('providers.body_text', AsyncMock(return_value='')), \
             patch('providers.observe', AsyncMock(side_effect=lambda *_: state_at(self.now) if state_at else IN_CALL)), \
             patch('providers.participant_count', AsyncMock(side_effect=lambda *_: timeline(self.now)[0])), \
             patch('builtins.print'):
            reason = await providers.monitor(page, provider, duration, lambda: False, ffmpeg,
                                             room=room,
                                             silent_seconds=lambda: timeline(self.now)[1], scheduled_end=end, report_silence=report_silence)
        return reason, self.now

    async def test_prolonged_silence_warns_once_and_clears_without_stopping(self):
        reports = []

        async def report(quiet):
            reports.append((self.now, quiet))
            if self.now == 90:
                raise RuntimeError('callback_unavailable')

        reason, _ = await self.watch(lambda now: (2, now if now < 150 else 0),
                                     duration=200, report_silence=report)
        self.assertEqual(reason, 'duration_limit')
        self.assertEqual(reports, [(30, False), (60, False), (90, True), (120, True), (150, False), (180, False)])

    async def test_warning_transitions_are_reported_between_heartbeats(self):
        reports = []

        async def report(quiet):
            reports.append((self.now, quiet))

        await self.watch(lambda now: (2, 95 if 12 <= now < 20 else 0), duration=60, report_silence=report)
        self.assertEqual(reports, [(12, True), (20, False), (50, False)])

    async def ended_text(self, state):
        page = MagicMock()
        page.wait_for_timeout = AsyncMock()
        ffmpeg = MagicMock()
        ffmpeg.poll.return_value = None
        stopped = MagicMock(side_effect=[False, False, False, True, True])
        with patch('providers.observe', AsyncMock(return_value=state)), \
             patch('builtins.print') as printed:
            reason = await providers.monitor(page, 'meet', 7200, stopped, ffmpeg)
        return reason, [call.args[0] for call in printed.call_args_list]

    async def test_ended_wording_while_still_in_the_call_does_not_stop_the_recording(self):
        reason, printed = await self.ended_text(dict(IN_CALL, end_phrase='call ended', end_notice=False))
        self.assertEqual(reason, 'execution_stopped')
        self.assertEqual(len(printed), 1)
        self.assertIn('"ended_notice_ignored"', printed[0])
        self.assertIn('"call ended"', printed[0])
        self.assertNotIn('Notetaker', printed[0])

    async def test_ended_wording_after_leaving_the_call_stops_the_recording(self):
        reason, _ = await self.ended_text(dict(IDLE, end_phrase='meeting ended', end_notice=True))
        self.assertEqual(reason, 'meeting_ended')

    async def test_access_revocation_wins_over_any_end_notice(self):
        for key in ('blocked', 'denied', 'consent_gate', 'removal_notice'):
            with self.subTest(key=key), self.assertRaisesRegex(RuntimeError, '^meeting_access_lost$'):
                await self.ended_text(dict(IDLE, end_phrase='meeting ended', end_notice=True, **{key: True}))

    async def test_unconfirmed_end_after_control_loss_stays_a_connection_failure(self):
        def state_at(now):
            return IN_CALL if now < 10 else dict(IDLE, end_phrase='call ended', end_notice=False)

        # The missing controls and zero count cannot establish a healthy,
        # silent room even if the calendar end has passed.
        with self.assertRaisesRegex(RuntimeError, '^meeting_connection_lost$'):
            await self.watch(lambda now: (3 if now < 10 else 0, 290 + now), end=0, state_at=state_at)
        self.assertEqual(self.now, 42)

    async def test_hidden_tiles_require_active_room_controls_and_never_override_a_lobby(self):
        with patch('providers.active_meet_controls', AsyncMock(return_value=True)) as verify:
            reason, _ = await self.watch(lambda _: (2, 0), state_at=lambda _: IDLE, room='same', duration=50)
            self.assertEqual(reason, 'duration_limit')
            verify.assert_awaited()
            verify.reset_mock()
            with self.assertRaisesRegex(RuntimeError, '^meeting_connection_lost$'):
                await self.watch(lambda _: (2, 0), state_at=lambda _: dict(IDLE, waiting=True), room='same')
            verify.assert_not_awaited()

    async def test_zero_count_never_confirms_alone_in_the_room(self):
        reason, watched = await self.watch(lambda now: (2, 0) if now < 10 else (0, now - 10), end=0, duration=180)
        self.assertEqual((reason, watched), ('duration_limit', 180))

    async def test_overrunning_conversation_is_recorded_until_the_room_empties(self):
        # Scheduled end at 600s; people talk until 1500s, then leave.
        def timeline(now):
            return (3, 0) if now < 1500 else (1, now - 1500)
        reason, watched = await self.watch(timeline, end=600)
        self.assertEqual(reason, 'room_empty')
        self.assertGreaterEqual(watched, 1560)
        self.assertLess(watched, 1570)

    async def test_no_show_is_left_at_the_scheduled_end(self):
        reason, watched = await self.watch(lambda now: (1, now), end=600)
        self.assertEqual(reason, 'meeting_silent')
        self.assertGreaterEqual(watched, 600)
        self.assertLess(watched, 610)

    async def test_room_that_empties_early_is_left_after_five_quiet_minutes(self):
        def timeline(now):
            return (2, 0) if now < 400 else (1, now - 400)
        reason, watched = await self.watch(timeline, end=3600)
        self.assertEqual(reason, 'room_empty')
        self.assertGreaterEqual(watched, 700)
        self.assertLess(watched, 710)

    async def test_quiet_meeting_with_people_present_is_kept_until_the_end(self):
        reason, watched = await self.watch(lambda now: (4, now), end=3600, duration=3000)
        self.assertEqual((reason, watched >= 3000), ('duration_limit', True))

    async def test_unknown_count_relies_on_silence_after_the_end(self):
        def timeline(now):
            return (None, 0) if now < 900 else (None, now - 900)
        reason, watched = await self.watch(timeline, end=600, provider='teams')
        self.assertEqual(reason, 'meeting_silent')
        self.assertGreaterEqual(watched, 1200)

    async def test_legacy_payload_without_presence_keeps_the_fixed_duration(self):
        page = MagicMock()
        self.now = 0

        async def wait(milliseconds):
            self.now += milliseconds / 1000

        page.wait_for_timeout = AsyncMock(side_effect=wait)
        ffmpeg = MagicMock()
        ffmpeg.poll.return_value = None
        count = AsyncMock(return_value=1)
        with patch('providers.time.monotonic', side_effect=lambda: self.now), \
             patch('providers.body_text', AsyncMock(return_value='')), \
             patch('providers.observe', AsyncMock(return_value=IN_CALL)), \
             patch('providers.participant_count', count):
            self.assertEqual(await providers.monitor(page, 'meet', 900, lambda: False, ffmpeg), 'duration_limit')
        count.assert_not_awaited()


class ParticipantCountTests(unittest.IsolatedAsyncioTestCase):
    async def test_larger_of_the_two_readings_wins_and_bad_readings_are_unknown(self):
        page = MagicMock()
        for reading, expected in [([1, 0], 1), ([1, 4], 4), ([3, 2], 3), ([0, 0], None),
                                  (2, None), ([], None), ([True, 1], None), ([-1, 2], None), (None, None)]:
            page.evaluate = AsyncMock(return_value=reading)
            with self.subTest(reading=reading):
                self.assertEqual(await providers.participant_count(page, 'meet'), expected)
        page.evaluate = AsyncMock(side_effect=RuntimeError('page closed'))
        self.assertIsNone(await providers.participant_count(page, 'meet'))
        self.assertIsNone(await providers.participant_count(page, 'teams'))


class EntryHoldTests(unittest.IsolatedAsyncioTestCase):
    async def test_early_recorder_waits_at_the_entry_page_until_the_start(self):
        self.now = 0
        page = MagicMock()
        page.url = 'https://meet.google.com/abc-defg-hij'
        page.goto = AsyncMock()

        async def wait(milliseconds):
            self.now += milliseconds / 1000

        page.wait_for_timeout = AsyncMock(side_effect=wait)
        clicked_at = []

        async def click(*_, before_click=None):
            clicked_at.append(self.now)
            return True

        async def observe(*_):
            return IN_CALL if clicked_at else IDLE

        payload = dict(provider='meet', meeting_url=page.url, admission_timeout_seconds=900, display_name='Recorder')
        callback = AsyncMock()
        with patch('providers.time.monotonic', side_effect=lambda: self.now), \
             patch('providers.observe', AsyncMock(side_effect=observe)), \
             patch('providers.click_first', AsyncMock(return_value=False)), \
             patch('providers.fill_first', AsyncMock(return_value=False)), \
             patch('providers.click_named_button', AsyncMock(side_effect=click)):
            await providers.prepare_and_join(page, payload, callback, lambda: False, join_not_before=90)
        self.assertEqual(len(clicked_at), 1)
        self.assertGreaterEqual(clicked_at[0], 90)
        self.assertLess(clicked_at[0], 92)
        self.assertEqual([call.args[0] for call in callback.await_args_list], ['requesting_entry', 'joined'])


class PilotEntryTests(unittest.IsolatedAsyncioTestCase):
    async def test_revocation_at_button_prevents_click(self):
        page, frame, button = MagicMock(), MagicMock(), MagicMock()
        page.frames = [frame]
        frame.get_by_role.return_value.all = AsyncMock(return_value=[button])
        button.is_visible = AsyncMock(return_value=True)
        button.is_enabled = AsyncMock(return_value=True)
        button.click = AsyncMock()
        authorize_entry = AsyncMock(side_effect=RuntimeError('entry_authorization_failed'))
        with self.assertRaisesRegex(RuntimeError, 'entry_authorization_failed'):
            await providers.click_named_button(page, ['Join now'], before_click=authorize_entry)
        button.click.assert_not_awaited()


class AudioActivityTests(unittest.TestCase):
    def test_silence_is_measured_from_the_last_audible_sample(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            audio = root / 'system-audio.wav'
            now = [100.0]
            with patch('worker.time.monotonic', side_effect=lambda: now[0]):
                activity = worker.AudioActivity(root)
                self.assertEqual(activity.silent_seconds(), 0)  # no file yet is not silence
                audio.write_bytes(bytes(worker.AudioActivity.HEADER_BYTES) + array.array('h', [0, 12, -30] * 4000).tobytes())
                now[0] = 130
                self.assertEqual(activity.silent_seconds(), 30)
                with audio.open('ab') as file:
                    file.write(array.array('h', [0, 2500, -2500] * 4000).tobytes())
                now[0] = 140
                self.assertEqual(activity.silent_seconds(), 0)
                with audio.open('ab') as file:
                    file.write(array.array('h', [5] * 12000).tobytes() + b'\x01')  # odd trailing byte
                now[0] = 200
                self.assertEqual(activity.silent_seconds(), 60)


class RecordingHeartbeatTests(unittest.TestCase):
    def test_heartbeat_is_authenticated_sequenced_and_single_attempt(self):
        payload = dict(output_bucket='private', execution_id='synthetic-execution', owner_id='owner-id',
                       callback_url='https://service.example/internal/bot/status', callback_token='synthetic-token')
        run = worker.Run(payload, MagicMock())
        with patch('worker.urlopen', side_effect=TimeoutError()) as request:
            with self.assertRaisesRegex(RuntimeError, '^callback_unavailable$'):
                run.callback_sync('recording', audio_warning='prolonged_silence')
            request.assert_called_once()
            self.assertEqual(request.call_args.kwargs, {'timeout': 3})
            envelope = request.call_args.args[0]
            self.assertEqual(envelope.get_header('Authorization'), 'Bearer synthetic-token')
            body = json.loads(envelope.data)
            self.assertEqual((body['execution_id'], body['owner_id'], body['sequence'], body['status'], body['audio_warning']),
                             ('synthetic-execution', 'owner-id', 1, 'recording', 'prolonged_silence'))
        response = MagicMock()
        response.__enter__.return_value.status = 204
        with patch('worker.urlopen', return_value=response) as request:
            run.callback_sync('recording', audio_warning=None)
            body = json.loads(request.call_args.args[0].data)
            self.assertEqual(body['sequence'], 2)
            self.assertIsNone(body['audio_warning'])


if __name__ == '__main__':
    unittest.main()
