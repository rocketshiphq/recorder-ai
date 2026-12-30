import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import Mock, patch

import gce_queue
import worker as bot_worker


class PilotQueueTests(unittest.TestCase):
    def setUp(self):
        self.owner = 'a' * 64
        self.execution = '470fbf06-b26d-4c48-b27a-70ac2732bf12'
        self.data = {'execution_id': self.execution, 'owner_hash': self.owner,
                     'entry_deadline': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()}

    def marker(self, data=None):
        data = self.data if data is None else data
        value = json.dumps(data).encode()
        return SimpleNamespace(
            name=f'ready/{data["execution_id"]}.json', size=len(value), generation=47,
            download_as_bytes=Mock(return_value=value), delete=Mock())

    def consume(self, existing_locks, result=1):
        marker = self.marker()
        claim = SimpleNamespace(exists=Mock(side_effect=existing_locks))
        output = SimpleNamespace(name='private-output', blob=Mock(return_value=claim))
        with patch.object(gce_queue, 'run_worker', return_value=result) as worker:
            metadata = gce_queue.read_marker(marker, {self.owner})
            gce_queue.consume(marker, metadata, output)
        marker.download_as_bytes.assert_called_once_with(if_generation_match=47, timeout=8)
        return worker, marker

    def test_consumed_marker_removed_after_worker_claim(self):
        worker, marker = self.consume([False, True])
        self.assertEqual(worker.call_args.args[0],
                         f'gs://private-output/reel-meetings/bot/{self.owner}/{self.execution}/payload.json')
        marker.delete.assert_called_once_with(if_generation_match=47, timeout=8)

    def test_existing_execution_is_never_run_again(self):
        worker, marker = self.consume([True])
        worker.assert_not_called()
        marker.delete.assert_called_once_with(if_generation_match=47, timeout=8)

    def test_unclaimed_execution_is_retained_for_retry(self):
        worker, marker = self.consume([False, False])
        worker.assert_called_once()
        marker.delete.assert_not_called()

    def test_handed_off_marker_waits_for_peer_without_relaunch_or_deletion(self):
        with patch.object(gce_queue, 'handed_off', {}):
            worker, marker = self.consume([False], gce_queue.AUTH_HANDOFF)
            worker.assert_called_once()
            marker.delete.assert_not_called()
            worker, marker = self.consume([False])
            worker.assert_not_called()
            marker.delete.assert_not_called()
            worker, marker = self.consume([True])
            worker.assert_not_called()
            marker.delete.assert_called_once()

    def test_expired_marker_is_retained_until_terminal_callback_succeeds(self):
        self.data['entry_deadline'] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        worker, marker = self.consume([False, False])
        self.assertTrue(worker.call_args.kwargs['expired'])
        marker.delete.assert_not_called()
        worker, marker = self.consume([False], result=0)
        self.assertTrue(worker.call_args.kwargs['expired'])
        marker.delete.assert_called_once_with(if_generation_match=47, timeout=8)

    def test_team_accepts_other_valid_hash_but_pilot_stays_owner_scoped(self):
        marker = self.marker()
        self.assertIsNotNone(gce_queue.read_marker(marker, None))
        self.assertIsNone(gce_queue.read_marker(marker, {'b' * 64}))
        marker.delete.assert_called_once()
        marker = self.marker({**self.data, 'owner_hash': 'unexpected'})
        self.assertIsNone(gce_queue.read_marker(marker, None))
        marker.delete.assert_called_once()

    def test_live_markers_prioritize_earliest_deadline_and_refresh_after_work(self):
        late = self.marker()
        earlier = self.marker({
            **self.data, 'execution_id': '44a545bb-ff77-4f77-baab-c26ff2c321a1',
            'entry_deadline': (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat(),
        })
        expired = self.marker({
            **self.data, 'execution_id': '01b2c393-b81d-43e8-92aa-d850c11225b3',
            'entry_deadline': (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
        })
        client = Mock()
        client.list_blobs.return_value = [expired, late, earlier]
        with patch.object(gce_queue, 'consume', return_value=True) as consume:
            self.assertFalse(gce_queue.poll_queue(client, Mock(), Mock(), {self.owner}))
        consume.assert_called_once()
        self.assertIs(consume.call_args.args[0], earlier)

    def test_idle_poweroff_only_after_consecutive_empty_polls(self):
        with TemporaryDirectory() as directory:
            env = {'BOT_GCE_TEAM_ENABLED': '1', 'BOT_GCE_IDLE_SECONDS': '60',
                   'BOT_GCE_PILOT_HOST_LOCK': str(Path(directory) / 'lock'),
                   'BOT_GOOGLE_CHROME_PROFILE_DIR': str(Path(directory) / 'profile'),
                   'BOT_GOOGLE_ACCOUNT_EMAIL': 'worker@cedar.example',
                   'BOT_GCE_PILOT_BUCKET': 'queue', 'BOT_BUCKET': 'artifacts'}
            with (patch.dict(os.environ, env, clear=True),
                  patch.object(gce_queue, 'STOPPING', False),
                  patch.object(gce_queue.signal, 'signal'),
                  patch.object(gce_queue.storage, 'Client'),
                  patch.object(gce_queue, 'poll_queue', side_effect=[True, OSError, True, True]) as poll,
                  patch.object(gce_queue.time, 'monotonic', side_effect=[0, 100, 160]),
                  patch.object(gce_queue.time, 'sleep'),
                  patch.object(gce_queue, 'poweroff_idle_host', return_value=True) as poweroff):
                gce_queue.main()
            self.assertEqual(poll.call_count, 4)
            self.assertIsNone(poll.call_args.args[-1])
            poweroff.assert_called_once_with()

    def test_runner_forwards_stop_to_its_active_worker_and_waits(self):
        worker = Mock()
        worker.poll.return_value = None

        def wait(timeout=None):
            if timeout is not None:
                gce_queue.stop(None, None)
                raise gce_queue.subprocess.TimeoutExpired('worker', timeout)

        worker.wait.side_effect = wait
        with patch.object(gce_queue, 'STOPPING', False), patch.object(gce_queue.subprocess, 'Popen') as launch:
            launch.return_value.__enter__.return_value = worker
            gce_queue.run_worker('gs://synthetic/payload.json')
        worker.terminate.assert_called_once_with()
        self.assertEqual(worker.wait.call_args.args, ())
        self.assertEqual(worker.wait.call_args.kwargs, {})

    def test_expiry_report_never_claims_or_opens_browser(self):
        execution = self.execution
        owner_hash = sha256(b'synthetic-owner').hexdigest()
        output_prefix = f'reel-meetings/bot/{owner_hash}/{execution}/'
        origin = 'https://meetings.cedar.example'
        payload = {
            'execution_id': execution, 'owner_id': 'synthetic-owner', 'gce_pilot': True,
            'provider': 'meet', 'meeting_url': 'https://meet.google.com/abc-defg-hij',
            'consent': {'confirmed': True}, 'callback_url': origin + '/internal/bot/status',
            'callback_token': 'x' * 32, 'output_bucket': 'bot-output', 'output_prefix': output_prefix,
            'display_name': 'Notetaker',
        }
        env = {'BOT_GCE_PILOT_WORKER': '1', 'BOT_GCE_REPORT_EXPIRY': '1',
               'BOT_BUCKET': 'bot-output', 'BOT_CALLBACK_ORIGIN': origin,
               'BOT_PAYLOAD_GCS_URI': 'gs://bot-output/' + output_prefix + 'payload.json'}
        for expired in [False, True]:
            with self.subTest(expired=expired):
                deadline = datetime.now(timezone.utc) + timedelta(minutes=-1 if expired else 1)
                payload['entry_deadline'] = deadline.isoformat()
                encoded = json.dumps(payload).encode()
                with (patch.dict(os.environ, env, clear=True),
                      patch.object(bot_worker.signal, 'signal'),
                      patch.object(gce_queue.storage, 'Client') as client,
                      patch.object(bot_worker.Run, 'claim') as claim,
                      patch.object(bot_worker, 'execute') as execute,
                      patch.object(bot_worker.Run, 'callback_sync') as callback):
                    blob = client.return_value.bucket.return_value.blob.return_value
                    blob.size, blob.generation = len(encoded), 1
                    blob.download_as_bytes.return_value = encoded
                    blob.exists.return_value = False
                    self.assertEqual(bot_worker.main(), 0 if expired else 1)
                claim.assert_not_called()
                execute.assert_not_called()
                if expired:
                    callback.assert_called_once_with('failed', detail='meet_worker_queue_expired')
                else:
                    callback.assert_not_called()

    def test_video_retry_survives_worker_exit_and_lost_upload_response(self):
        from google.api_core.exceptions import PreconditionFailed
        from base64 import b64encode
        from hashlib import md5
        import shutil

        owner = sha256(b'synthetic-owner').hexdigest()
        prefix = f'reel-meetings/bot/{owner}/{self.execution}/'
        origin = 'https://meetings.cedar.example'
        payload = {
            'execution_id': self.execution, 'owner_id': 'synthetic-owner', 'gce_pilot': True,
            'provider': 'meet', 'meeting_url': 'https://meet.google.com/abc-defg-hij',
            'consent': {'confirmed': True, 'video': True}, 'capture_video': True,
            'callback_url': origin + '/internal/bot/status', 'callback_token': 'x' * 32,
            'output_bucket': 'bot-output', 'output_prefix': prefix, 'display_name': 'Notetaker',
            'entry_deadline': self.data['entry_deadline'],
        }
        output = Mock()
        output.name = payload['output_bucket']
        client = Mock()
        client.bucket.return_value = output
        video = Mock(name='video')
        video.name = prefix + 'recording.mp4'
        video.upload_from_filename.side_effect = [IOError(), PreconditionFailed('already exists'),
                                                 PreconditionFailed('already exists')]
        source = Mock(size=100, generation=55)
        source.download_as_bytes.return_value = json.dumps(payload).encode()
        lock = Mock()
        lock.exists.return_value = True
        blobs = {prefix + 'payload.json': source, prefix + 'execution.lock': lock,
                 video.name: video, prefix + 'system-audio.wav': Mock()}
        blobs[prefix + 'system-audio.wav'].name = prefix + 'system-audio.wav'
        output.blob.side_effect = blobs.__getitem__
        with TemporaryDirectory() as directory, patch.dict(os.environ, {
                'BOT_CALLBACK_ORIGIN': origin, 'BOT_GOOGLE_CHROME_PROFILE_DIR': directory + '/profile'
        }), patch.object(gce_queue, 'STOPPING', False), patch.object(gce_queue, 'run_worker') as launch:
            root = Path(directory) / 'scratch'
            root.mkdir()
            (root / 'system-audio.wav').write_bytes(b'audio')
            (root / 'recording.mp4').write_bytes(b'video')
            result = bot_worker.Run(payload, client).upload(root)
            self.assertEqual(list(result), ['system-audio.wav'])
            shutil.rmtree(root)
            pending, = bot_worker.video_spool().iterdir()
            self.assertEqual(pending.stat().st_mode & 0o777, 0o600)
            self.assertEqual(pending.read_bytes(), b'video')
            gce_queue.retry_videos(client, output, {'b' * 64})
            self.assertEqual(video.upload_from_filename.call_count, 1)
            source.download_as_bytes.return_value = json.dumps({**payload, 'consent': {'confirmed': True}}).encode()
            gce_queue.retry_videos(client, output, {owner})
            self.assertEqual(video.upload_from_filename.call_count, 1)
            source.download_as_bytes.return_value = json.dumps(payload).encode()
            with patch.object(bot_worker, 'urlopen') as send:
                for status in [403, 404, 500]:
                    send.return_value.__enter__.return_value.status = status
                    gce_queue.retry_videos(client, output, {owner})
                    self.assertTrue(pending.exists())
                    self.assertEqual(video.upload_from_filename.call_count, 1)
                    self.assertEqual(send.call_args.args[0].full_url, origin + '/internal/bot/video/authorize')
                send.side_effect = TimeoutError()
                gce_queue.retry_videos(client, output, {owner})
                self.assertEqual(video.upload_from_filename.call_count, 1)
                send.side_effect = None
                send.return_value.__enter__.return_value.status = 204
                send.return_value.__enter__.side_effect = [SimpleNamespace(status=204), SimpleNamespace(status=409)]
                gce_queue.retry_videos(client, output, {owner})
                self.assertTrue(pending.exists())
                send.return_value.__enter__.side_effect = None
                gce_queue.retry_videos(client, output, {owner})
                self.assertFalse(pending.exists())
                request = send.call_args.args[0]
                self.assertEqual(request.full_url, origin + '/internal/bot/video')
                self.assertEqual(json.loads(request.data), {
                    'owner_id': payload['owner_id'], 'execution_id': self.execution, 'size_bytes': 5,
                    'md5': b64encode(md5(b'video').digest()).decode(),
                })
            self.assertEqual(video.upload_from_filename.call_count, 3)
            self.assertEqual(video.upload_from_filename.call_args.kwargs['if_generation_match'], 0)
            blobs[prefix + 'system-audio.wav'].upload_from_filename.assert_called_once()
            launch.assert_not_called()
