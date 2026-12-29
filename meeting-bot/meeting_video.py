"""Optional video of one admitted Google Meet tab. Audio capture remains independent."""
import asyncio
import json
import subprocess
import time
import wave

from policy import meeting_url

FPS = 10


def verify_video(path, duration):
    info = json.loads(subprocess.check_output([
        'ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,duration', '-of', 'json', str(path)
    ], stderr=subprocess.DEVNULL, timeout=12))
    streams = info.get('streams', [])
    return (len(streams) == 2 and {s['codec_name'] for s in streams} == {'h264', 'aac'}
            and all(abs(float(s['duration']) - duration) <= 0.4 for s in streams))


class MeetingVideo:
    """Encode only the meeting viewport. Never record the host display or another tab."""
    def __init__(self, page, room, root, started):
        self.page, self.room, self.root, self.started = page, room, root, started
        self.path = root / 'picture.mp4'
        self.closing = False
        self.navigated = False
        self.frames = 0
        self.task = asyncio.create_task(self.capture())

    def on_navigation(self, frame):
        if frame == self.page.main_frame:
            self.navigated = True

    def in_room(self):
        return not self.navigated and meeting_url('meet', self.page.url) == self.room

    async def capture(self):
        process = None
        try:
            if not self.in_room():
                return False
            self.page.on('framenavigated', self.on_navigation)
            process = await asyncio.create_subprocess_exec(
                'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
                '-f', 'image2pipe', '-framerate', str(FPS), '-vcodec', 'mjpeg', '-i', 'pipe:0',
                '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'veryfast',
                '-crf', '24', '-maxrate', '1200k', '-bufsize', '2400k', '-g', str(2 * FPS),
                '-pix_fmt', 'yuv420p', '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
                str(self.path), stdin=asyncio.subprocess.PIPE, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL)
            while not self.closing and self.in_room():
                image = await self.page.screenshot(type='jpeg', quality=82, timeout=2500)
                if self.closing or not self.in_room():
                    break
                # Repeated frames preserve wall time during ordinary rendering jitter.
                target = 1 + int((time.monotonic() - self.started) * FPS)
                if target - self.frames > 4 * FPS:
                    return False
                while self.frames < target:
                    process.stdin.write(image)
                    await asyncio.wait_for(process.stdin.drain(), 2)
                    self.frames += 1
                await asyncio.sleep(max(0, self.started + self.frames / FPS - time.monotonic()))
            process.stdin.close()
            return await asyncio.wait_for(process.wait(), 8) == 0 and self.frames > 0
        except Exception:
            return False
        finally:
            if process and process.returncode is None:
                process.kill()
                await process.wait()
            self.page.remove_listener('framenavigated', self.on_navigation)

    def mux(self):
        audio = self.root / 'system-audio.wav'
        with wave.open(str(audio), 'rb') as source:
            duration = source.getnframes() / source.getframerate()
        if duration <= 0 or abs(duration - self.frames / FPS) > 1.5:
            return False
        path = self.root / 'combined.mp4'
        subprocess.run([
            'ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', str(self.path), '-i', str(audio),
            '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k',
            '-movflags', '+faststart', '-shortest', str(path)
        ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=150)
        if not verify_video(path, duration):
            return False
        path.replace(self.root / 'recording.mp4')
        return True

    async def finish(self):
        self.closing = True
        try:
            return await asyncio.wait_for(self.task, 14) and await asyncio.to_thread(self.mux)
        except Exception:
            return False
