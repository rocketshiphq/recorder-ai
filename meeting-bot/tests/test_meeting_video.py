import asyncio
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import MagicMock, AsyncMock
import wave

from meeting_video import MEET_VIEW, TIP_STYLE, MeetingVideo, playback_end, verify_video
from worker import Run


class VideoTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.room = 'https://meet.google.com/abc-defg-hij'
        self.page = MagicMock(url=self.room)
        self.page.screenshot = AsyncMock()
        self.page.evaluate = AsyncMock(return_value={'idle': False, 'tip': False})

    @unittest.skipUnless(os.environ.get('REEL_BROWSER_CAPTION_FIXTURES') == '1', 'requires Chromium')
    async def test_mask_late_translation_tip_only_in_screenshots_and_detect_visual_activity(self):
        from playwright.async_api import async_playwright
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True)
            try:
                page = await browser.new_page()
                await page.set_content('''<button aria-label="Leave call">Leave</button>
                    <div data-participant-id="sample">Guest</div>
                    <div role="dialog">Taking notes<button>Close</button></div>''')
                original = await page.screenshot()
                self.assertEqual(await page.evaluate(MEET_VIEW), {'idle': True, 'tip': False})
                await page.evaluate("""() => {
                    document.addEventListener('click', () => window.clicked = true);
                    document.body.insertAdjacentHTML('beforeend', `<div style="width:300px;position:fixed;top:100px">
                        <h2>Let others translate what you say</h2>
                        <button aria-label="Close">X</button><button>Allow translation</button></div>`);
                }""")
                self.assertTrue((await page.evaluate(MEET_VIEW))['tip'])
                self.assertEqual(await page.screenshot(style=TIP_STYLE), original)
                self.assertNotEqual(await page.screenshot(), original)
                self.assertFalse(await page.evaluate('!!window.clicked'))
                await page.locator('h2').evaluate("el => el.textContent = 'Consent required'")
                self.assertFalse((await page.evaluate(MEET_VIEW))['tip'])
                self.assertEqual(await page.locator('[data-reel-translation-tip]').count(), 0)
                for media in ['<video></video>', '<canvas></canvas>', '<div aria-label="Presenting">Slides</div>', '']:
                    tile = '<div data-participant-id="id">Guest</div>' if media else ''
                    await page.set_content(f'<button aria-label="Leave call">Leave</button>{tile}{media}')
                    self.assertFalse((await page.evaluate(MEET_VIEW))['idle'])
            finally:
                await browser.close()

    def test_tail_requires_zero_samples_idle_picture_and_no_later_caption(self):
        audio = self.root / 'system-audio.wav'
        captions = self.root / 'captions.json'

        def end(*, last=5, idle_since=0):
            with wave.open(str(audio), 'wb') as out:
                out.setparams((1, 2, 16000, 0, 'NONE', 'none'))
                pcm = bytearray(16000 * 2 * 120)
                if last:
                    pcm[last * 32000 - 2] = 1  # Smallest nonzero PCM value.
                out.writeframes(pcm)
            with wave.open(str(audio), 'rb') as source:
                return playback_end(source, 120, idle_since, captions)
        self.assertEqual(end(), 20)
        self.assertEqual(end(idle_since=12), 27)
        self.assertEqual(end(last=117), 120)
        self.assertEqual(end(last=None), 120)
        self.assertEqual(end(idle_since=None), 120)
        self.assertEqual(end(idle_since=31), 120)
        captions.write_text('{"turns":[{"end":13}]}')
        self.assertEqual(end(), 28)
        captions.write_text('{"turns":[{"end":91}]}')
        self.assertEqual(end(), 120)
        captions.write_text('malformed')
        self.assertEqual(end(), 120)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_trim_only_finalized_idle_video_preserves_recovery_and_sync(self):
        audio = self.root / 'system-audio.wav'
        video = MeetingVideo.__new__(MeetingVideo)
        video.root, video.path = self.root, self.root / 'picture.mp4'
        video.frames, video.idle_since = 1200, 5
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                        'color=size=160x90:rate=10:duration=120', '-c:v', 'libx264', '-threads', '2',
                        '-g', '20', '-movflags', '+frag_keyframe+empty_moov+default_base_moof', str(video.path)],
                       check=True)
        subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                        'sine=frequency=450:sample_rate=16000:duration=4', '-af', 'apad=whole_dur=120',
                        str(audio)], check=True)
        original = audio.read_bytes()
        self.assertTrue(video.mux(trim_idle=True))
        self.assertTrue(verify_video(self.root / 'recording.mp4', 20))
        self.assertEqual(audio.read_bytes(), original)
        self.assertTrue(video.mux())
        self.assertTrue(verify_video(self.root / 'recording.mp4', 120))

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
