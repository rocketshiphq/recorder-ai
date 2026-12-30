"""Optional video of one admitted Google Meet tab. Audio capture remains independent."""
import asyncio
import json
import subprocess
import time
import wave

from policy import meeting_url

FPS = 10
IDLE_SECONDS = 90
TAIL_PAD_SECONDS = 15

# Never click a translation/consent control. Only make the specific Meet tip
# transparent during screenshots, and recheck for late or recycled overlays.
MEET_VIEW = r"""() => {
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
    const text = el => el.textContent.trim().replace(/\s+/g, ' ');
    const controls = 'button, [role="button"]';
    document.querySelectorAll('[data-reel-translation-tip]').forEach(el =>
        el.removeAttribute('data-reel-translation-tip'));
    let tip = false;
    for (const button of document.querySelectorAll(controls)) {
        if (text(button) !== 'Allow translation' || !visible(button)) continue;
        for (let box = button.parentElement; box && box !== document.body; box = box.parentElement) {
            if (box.offsetWidth > innerWidth * .65 || box.offsetHeight > innerHeight * .7) break;
            const buttons = [...box.querySelectorAll(controls)];
            if (buttons.length > 2) break;
            if (!buttons.some(b => b !== button && visible(b) &&
                /^(close|dismiss)$/i.test(b.getAttribute('aria-label') || text(b)))) continue;
            if (![...box.querySelectorAll('*')].some(el =>
                text(el) === 'Let others translate what you say' && visible(el))) continue;
            box.setAttribute('data-reel-translation-tip', '');
            tip = true;
            break;
        }
    }
    // A quiet screen share or camera feed still belongs in the recording.
    const any = selector => [...document.querySelectorAll(selector)].some(visible);
    const idle = any('[data-participant-id]') && any('button[aria-label^="Leave call" i]') &&
        !any('video, canvas, [aria-label*="presenting" i], [data-is-presenting="true"]');
    return {tip, idle};
}"""
TIP_STYLE = '[data-reel-translation-tip] { opacity: 0 !important; }'


def playback_end(source, duration, idle_since, captions):
    """Cut only the tail of the MP4. Leave the recovery WAV and every existing timestamp intact."""
    if idle_since is None or duration - idle_since < IDLE_SECONDS:
        return duration
    try:
        if captions.exists():
            for turn in json.loads(captions.read_bytes())['turns']:
                idle_since = max(idle_since, turn['end'])
        if (source.getnchannels(), source.getsampwidth(), source.getframerate()) != (1, 2, 16000):
            return duration
        # A single nonzero sample, even far below our speech warning level,
        # counts as audio. Read backwards in bounded blocks after capture ends.
        end = source.getnframes()
        while end:
            start = max(0, end - 160000)
            source.setpos(start)
            pcm = source.readframes(end - start)
            if len(pcm) != (end - start) * 2:
                return duration
            sound = pcm.rstrip(b'\0')
            if sound:
                last = max(idle_since, (start + (len(sound) + 1) // 2) / 16000)
                return last + TAIL_PAD_SECONDS if duration - last >= IDLE_SECONDS else duration
            end = start
    except (EOFError, OSError, KeyError, TypeError, ValueError, wave.Error):
        pass
    return duration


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
        self.idle_since = None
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
            checked, style = None, None
            while not self.closing and self.in_room():
                elapsed = time.monotonic() - self.started
                if checked is None or elapsed - checked >= 1:
                    try:
                        async with asyncio.timeout(.5):
                            view = await self.page.evaluate(MEET_VIEW)
                    except Exception:
                        view = {}
                    if not isinstance(view, dict):
                        view = {}
                    if view.get('idle') is not True:
                        self.idle_since = None
                    elif self.idle_since is None or checked is None or elapsed - checked > 2:
                        self.idle_since = elapsed
                    checked = elapsed
                    style = TIP_STYLE if view.get('tip') else None
                    if self.closing or not self.in_room():
                        break
                image = await self.page.screenshot(type='jpeg', quality=82, timeout=2500, style=style)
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

    def mux(self, trim_idle=False):
        audio = self.root / 'system-audio.wav'
        with wave.open(str(audio), 'rb') as source:
            duration = source.getnframes() / source.getframerate()
            if duration <= 0 or abs(duration - self.frames / FPS) > 1.5:
                return False
            end = playback_end(source, duration, self.idle_since, self.root / 'captions.json') if trim_idle else duration
        path = self.root / 'combined.mp4'
        subprocess.run([
            'ffmpeg', '-nostdin', '-v', 'error', '-y', '-i', str(self.path), '-i', str(audio),
            '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k',
            '-movflags', '+faststart', '-shortest', *(['-t', str(end)] if end < duration else []), str(path)
        ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=150)
        if not verify_video(path, end):
            return False
        path.replace(self.root / 'recording.mp4')
        return True

    async def finish(self, *, trim_idle=False):
        self.closing = True
        try:
            return await asyncio.wait_for(self.task, 14) and await asyncio.to_thread(self.mux, trim_idle)
        except Exception:
            return False
