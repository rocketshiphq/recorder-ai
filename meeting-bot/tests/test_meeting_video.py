import asyncio
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import MagicMock, AsyncMock

from meeting_video import MeetingVideo, verify_video
from worker import Run


class VideoTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.room = 'https://meet.google.com/abc-defg-hij'
        self.page = MagicMock(url=self.room)
        self.page.screenshot = AsyncMock()

    async def test_never_capture_unrelated_page(self):
        self.page.url = 'https://accounts.google.com/'
        video = MeetingVideo(self.page, self.room, self.root, time.monotonic())
        self.assertFalse(await video.finish())
        self.page.screenshot.assert_not_called()

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    async def test_bound_page_produces_playable_file_and_stops_on_navigation(self):
        jpeg = subprocess.check_output(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
            'testsrc2=size=320x240:rate=10', '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', '-'])
        self.page.screenshot.return_value = jpeg
        begin = time.monotonic()
        video = MeetingVideo(self.page, self.room, self.root, begin)
        await asyncio.sleep(1.4)
        self.page.on.call_args.args[1](self.page.main_frame)
        await asyncio.wait_for(asyncio.shield(video.task), 6)
        count = self.page.screenshot.await_count
        self.assertGreater(count, 2)
        duration = video.frames / 10
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=16000',
                        '-t', str(duration), str(self.root / 'system-audio.wav')], check=True)
        self.assertTrue(await video.finish())
        self.assertTrue(verify_video(self.root / 'recording.mp4', duration))
        self.assertEqual(self.page.screenshot.await_count, count)

    def test_upload_video_only_when_enabled_and_keep_audio_if_video_upload_fails(self):
        (self.root / 'system-audio.wav').write_bytes(b'audio')
        (self.root / 'recording.mp4').write_bytes(b'video')
        for enabled, fail in [(False, False), (True, False), (True, True)]:
            payload = dict(execution_id='test', output_prefix='private/', output_bucket='test',
                           capture_video=enabled, provider='meet')
            run = Run(payload, MagicMock())
            def blob(name):
                item = MagicMock()
                item.name = name
                if fail and name.endswith('.mp4'):
                    item.upload_from_filename.side_effect = IOError()
                return item
            run.bucket.blob.side_effect = blob
            result = run.upload(self.root)
            self.assertIn('system-audio.wav', result)
            self.assertEqual('recording.mp4' in result, enabled and not fail)
