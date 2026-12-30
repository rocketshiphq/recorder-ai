"""One private payload, one guest attempt, one owner-scoped artifact set."""
import array
import asyncio
import base64
import hashlib
import json
from http.client import HTTPSConnection
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import time
import traceback
from datetime import datetime, timezone
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from captions import CAPTIONS_FILENAME, CaptionCapture, write_unavailable
from captions import MAX_BYTES as MAX_CAPTION_BYTES, SOURCES as CAPTION_SOURCES
from policy import AUTH_HANDOFF, PROVIDER_ACTION_CODES, meeting_url, validate_payload

STOPPED = False
GOOGLE_AUTH_PREFLIGHT_FAILURES = {
    'google_auth_sign_in_required', 'google_auth_unexpected_page',
    'google_auth_navigation_unavailable', 'google_auth_indicator_unavailable',
}
SAFE_DETAILS = {
    'denied', 'human_action_required', 'admission_timeout', 'join_not_available',
    'join_page_unavailable', 'admission_unconfirmed', 'execution_stopped', 'entry_authorization_failed',
    'meeting_access_lost', 'meeting_connection_lost', 'recorder_exited', 'media_stalled',
    'recorder_start_failed', 'callback_unavailable', 'display_unavailable',
    'transcription_failed', 'transcription_timeout', 'artifact_upload_failed',
    'meeting_ended', 'duration_limit', 'runtime_failure', 'capture_deadline_expired',
    'room_empty', 'meeting_silent',
    'media_start_failed', 'driver_start_failed', 'browser_launch_failed', 'context_create_failed',
    'guest_join_failed', 'recording_start_failed', 'recording_monitor_failed',
    'media_start_timeout', 'driver_start_timeout', 'browser_launch_timeout', 'context_create_timeout',
    'guest_join_timeout', 'recording_start_timeout', 'recording_monitor_timeout',
    'google_auth_profile_invalid', 'google_auth_profile_unavailable', 'google_auth_account_mismatch',
    *GOOGLE_AUTH_PREFLIGHT_FAILURES, *PROVIDER_ACTION_CODES,
}
DIAGNOSTIC_TEXT = """([url, blockedText, captionRoots, readText]) => {
    if (location.href !== url || !document.body) return null;
    const verification = 'input[type="email"], input[type="password"], input[autocomplete="one-time-code"], '
        + 'iframe[title*="captcha" i][title*="challenge" i], iframe[src*="recaptcha"][src*="/bframe"], '
        + 'iframe[src*="hcaptcha"], #recaptcha-anchor, #captcha';
    const hasVerification = [...document.querySelectorAll(verification)].some(
        element => element.getClientRects().length && getComputedStyle(element).visibility === 'visible');
    if (hasVerification) return null;
    const text = (%s)(document.body, captionRoots);
    if (new RegExp(blockedText, 'i').test(text)) return null;
    return readText ? text : '';
}"""


def stop(_sig, _frame):
    global STOPPED
    STOPPED = True


def now():
    return datetime.now(timezone.utc).isoformat()


def failure_metadata(error):
    # Operators may opt into code locations without capturing the page, error
    # message, URL, browser profile or meeting content.
    if os.environ.get('BOT_DIAGNOSTICS') != '1' and os.environ.get('BOT_FAILURE_LOCATION') != '1':
        return {}
    result = {'exception_type': type(error).__name__}
    for frame in reversed(traceback.extract_tb(error.__traceback__)):
        source = Path(frame.filename)
        if (source.resolve().parent == Path(__file__).resolve().parent
                and source.name in {'worker.py', 'providers.py', 'policy.py', 'transcribe.py'}):
            result.update(failure_module=source.name, failure_function=frame.name, failure_line=frame.lineno)
            break
    return result


def stop_process(process, *, timeout=20):
    if process is not None and process.poll() is None:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def video_spool():
    # The Chrome profile lives on the persistent disk. Keep recordings outside
    # the profile and the versioned application directory across upgrades.
    return Path(os.environ['BOT_GOOGLE_CHROME_PROFILE_DIR']).parent / '.reel-pending-video'


def check_video_spool(directory):
    if directory.is_symlink() or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077:
        raise PermissionError('unsafe_video_spool')


def stage_video(payload, video):
    directory = video_spool()
    directory.mkdir(mode=0o700, exist_ok=True)
    check_video_spool(directory)
    owner = hashlib.sha256(payload['owner_id'].encode()).hexdigest()
    pending = directory / f"{owner}-{payload['execution_id']}.mp4"
    # A same-disk hard link avoids doubling the peak space needed for a long meeting.
    if video.stat().st_dev == directory.stat().st_dev:
        with video.open('rb') as source:
            os.fchmod(source.fileno(), 0o600)
            os.fsync(source.fileno())
        os.link(video, pending)
    else:
        with tempfile.NamedTemporaryFile(dir=directory, prefix='.partial-', delete=False) as temp:
            try:
                with video.open('rb') as source:
                    shutil.copyfileobj(source, temp)
                temp.flush()
                os.fsync(temp.fileno())
                os.link(temp.name, pending)
            finally:
                os.unlink(temp.name)
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return pending


def read_payload(bucket, name):
    blob = bucket.blob(name)
    blob.reload(timeout=30)
    if not blob.size or blob.size > 65536:
        raise ValueError('invalid_payload_size')
    return validate_payload(json.loads(blob.download_as_bytes(timeout=30, if_generation_match=blob.generation)),
                            os.environ['BOT_CALLBACK_ORIGIN'])


class Run:
    def __init__(self, payload, client):
        self.p = payload
        self.client = client
        self.bucket = client.bucket(payload['output_bucket'])
        self.artifacts = {}
        self.sequence = 0
        self.claimed = False
        self.defer_claim = False

    def claim(self):
        # Atomic create survives separate Cloud Run executions; duplicates never join.
        from google.api_core.exceptions import PreconditionFailed
        try:
            self.bucket.blob(self.p['output_prefix'] + 'execution.lock').upload_from_string(
                json.dumps({'execution_id': self.p['execution_id'], 'claimed_at': now()}),
                content_type='application/json', if_generation_match=0, timeout=30)
            self.claimed = True
        except PreconditionFailed:
            return False
        return True

    def callback_sync(self, status, **extra):
        self.sequence += 1
        body = {'execution_id': self.p['execution_id'], 'owner_id': self.p['owner_id'],
                'status': status, 'at': now(), 'sequence': self.sequence, **extra}
        encoded = json.dumps(body).encode()
        req = Request(self.p['callback_url'], data=encoded, method='POST', headers={
            'Authorization': 'Bearer ' + self.p['callback_token'], 'Content-Type': 'application/json'})
        # A callback retry repeats the same sequence and does not create a new join.
        advisory = 'audio_warning' in extra
        for attempt in range(3):
            try:
                with urlopen(req, timeout=3 if advisory else 15) as response:
                    if not 200 <= response.status < 300:
                        raise RuntimeError('callback_rejected')
                return
            except Exception:
                if advisory or attempt == 2:
                    raise RuntimeError('callback_unavailable') from None
                time.sleep(attempt + 1)

    async def callback(self, status, **extra):
        await asyncio.to_thread(self.callback_sync, status, **extra)
        log = {'execution_id': self.p['execution_id'], 'status': status}
        if extra.get('detail') in SAFE_DETAILS:
            log['detail'] = extra['detail']
        print(json.dumps(log), flush=True)

    async def authorize_entry(self, *, handoff=False):
        def check():
            if seconds_until(self.p, 'entry_deadline') <= 0:
                raise RuntimeError('entry_authorization_failed')
            callback = urlsplit(self.p['callback_url'])
            conn = HTTPSConnection(callback.hostname, port=callback.port, timeout=12 if handoff else 4)
            try:
                path = '/internal/bot/auth-handoff' if handoff else '/internal/bot/authorize-entry'
                conn.request('POST', path, json.dumps({
                    'execution_id': self.p['execution_id'], 'owner_id': self.p['owner_id'],
                }), {'Authorization': 'Bearer ' + self.p['callback_token'],
                      'Content-Type': 'application/json'})
                status = conn.getresponse().status
                if handoff and status in (403, 409):
                    return False
                if status != (202 if handoff else 204) or seconds_until(self.p, 'entry_deadline') <= 0:
                    raise RuntimeError('entry_authorization_failed')
                return True
            except Exception:
                raise RuntimeError('entry_authorization_failed') from None
            finally:
                conn.close()

        return await asyncio.to_thread(check)

    async def diagnostic(self, page, stage):
        """Opt-in private QA snapshots; never include content in callbacks or logs."""
        if os.environ.get('BOT_DIAGNOSTICS') != '1':
            return
        if stage not in {'navigation', 'waiting', 'failed'}:
            return
        url = page.url
        try:
            provider = self.p.get('provider')
            expected = urlsplit(meeting_url(provider, self.p.get('meeting_url')))
            current = urlsplit(meeting_url(provider, url))
            if urlsplit(url).hostname != expected.hostname or current.path.rstrip('/') != expected.path.rstrip('/'):
                return
        except (AttributeError, TypeError, ValueError):
            return

        prefix = self.p['output_prefix'] + 'debug/' + stage

        async def upload_debug(suffix, data, mime):
            await asyncio.to_thread(self.bucket.blob(prefix + suffix).upload_from_string,
                                    data, content_type=mime, timeout=10, retry=None)

        navigated = False

        def on_navigation(frame):
            nonlocal navigated
            if frame == page.main_frame:
                navigated = True

        from providers import BLOCKED, CONTROL_TEXT, caption_roots
        read_diagnostic = DIAGNOSTIC_TEXT % CONTROL_TEXT
        roots = caption_roots()
        page.on('framenavigated', on_navigation)
        try:
            async with asyncio.timeout(2):
                text = await page.evaluate(read_diagnostic, [url, BLOCKED.pattern, roots, True])
            if text is None or navigated or page.url != url:
                return
            screenshot = None
            try:
                # Mask embedded frames and live captions in the snapshot.
                screenshot = await page.screenshot(type='png', full_page=False, timeout=4000,
                                                   mask=[page.locator('iframe, frame, ' + roots)])
            except Exception:
                pass
            if navigated or page.url != url:
                return
            async with asyncio.timeout(2):
                safe = await page.evaluate(read_diagnostic, [url, BLOCKED.pattern, roots, False])
            if safe is None or navigated or page.url != url:
                return
        except Exception:
            return
        finally:
            page.remove_listener('framenavigated', on_navigation)

        text = (text or '[No visible body text available]').encode('utf-8')[:262144]
        for suffix, data, mime in (('.txt', text, 'text/plain; charset=utf-8'), ('.png', screenshot, 'image/png')):
            if data is not None:
                try:
                    await upload_debug(suffix, data, mime)
                except Exception:
                    pass

    def upload_video(self, video):
        blob = self.bucket.blob(self.p['output_prefix'] + 'recording.mp4')
        blob.upload_from_filename(str(video), content_type='video/mp4', if_generation_match=0,
                                  timeout=60, retry=None)
        self.artifacts['recording.mp4'] = {
            'gcs_uri': 'gs://' + self.p['output_bucket'] + '/' + blob.name,
            'size_bytes': video.stat().st_size, 'content_type': 'video/mp4',
        }

    def recover_video(self, pending):
        from google.api_core.exceptions import PreconditionFailed
        video_url = self.p['callback_url'].removesuffix('/status') + '/video'
        headers = {'Authorization': 'Bearer ' + self.p['callback_token'], 'Content-Type': 'application/json'}
        identity = {'execution_id': self.p['execution_id'], 'owner_id': self.p['owner_id']}
        # The original payload can outlive a revoked or deleted execution.
        authorize = Request(video_url + '/authorize', data=json.dumps(identity).encode(), headers=headers)
        with urlopen(authorize, timeout=15) as response:
            if response.status != 204:
                raise RuntimeError('video_recovery_denied')
        try:
            self.upload_video(pending)
        except PreconditionFailed:
            # A lost response can leave a complete, immutable object. The VM
            # cannot read it. Require a checksum match from the meeting service.
            pass
        digest = hashlib.md5()
        with pending.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
        checksum = base64.b64encode(digest.digest()).decode('ascii')
        body = json.dumps({**identity, 'size_bytes': pending.stat().st_size, 'md5': checksum}).encode()
        request = Request(video_url, data=body, headers=headers)
        with urlopen(request, timeout=15) as response:
            if response.status != 204:
                raise RuntimeError('video_recovery_unconfirmed')
        pending.unlink()

    def upload(self, root):
        video = root / 'recording.mp4'
        pending = None
        capture_video = self.p.get('capture_video') is True and self.p.get('provider') == 'meet'
        if capture_video and self.p.get('gce_pilot') is True:
            try:
                if video.is_file() and video.stat().st_size:
                    pending = stage_video(self.p, video)
            except Exception:
                print(json.dumps({'execution_id': self.p['execution_id'],
                                  'status': 'video_staging_failed'}), flush=True)
        types = {'system-audio.wav': 'audio/wav',
                 'transcript.json': 'application/json', 'transcript.txt': 'text/plain',
                 'summary.json': 'application/json'}
        for name, mime in types.items():
            file = root / name
            if not file.exists() or not file.stat().st_size:
                continue
            blob = self.bucket.blob(self.p['output_prefix'] + name)
            blob.upload_from_filename(str(file), content_type=mime, if_generation_match=0, timeout=300)
            self.artifacts[name] = {'gcs_uri': 'gs://' + self.p['output_bucket'] + '/' + blob.name,
                                    'size_bytes': file.stat().st_size, 'content_type': mime}
        if self.p.get('provider') in CAPTION_SOURCES:
            try:
                file = root / CAPTIONS_FILENAME
                if file.is_file() and 0 < (size := file.stat().st_size) <= MAX_CAPTION_BYTES:
                    name = self.p['output_prefix'] + CAPTIONS_FILENAME
                    self.bucket.blob(name).upload_from_filename(
                        str(file), content_type='application/json', if_generation_match=0, timeout=5, retry=None)
                    self.artifacts[CAPTIONS_FILENAME] = {
                        'gcs_uri': 'gs://' + self.p['output_bucket'] + '/' + name,
                        'size_bytes': size, 'content_type': 'application/json',
                    }
            except Exception:
                pass
        # A video failure must never invalidate a healthy audio recording or notes.
        if capture_video:
            try:
                if video.is_file() and video.stat().st_size:
                    self.upload_video(pending or video)
                    if pending:
                        pending.unlink()
            except Exception:
                print(json.dumps({'execution_id': self.p['execution_id'], 'status': 'video_upload_failed'}), flush=True)
        return self.artifacts


class MediaStartupError(Exception):
    def __init__(self, step, reason, exit_code=None):
        self.step = step
        self.reason = reason
        self.exit_code = exit_code


def startup_budget(deadline):
    if STOPPED:
        raise RuntimeError('execution_stopped')
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise MediaStartupError('startup_budget', 'timeout')
    return remaining


def media_command(step, args, deadline):
    try:
        subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       timeout=min(3, startup_budget(deadline)))
    except subprocess.CalledProcessError as error:
        raise MediaStartupError(step, 'nonzero_exit', error.returncode) from None
    except subprocess.TimeoutExpired:
        raise MediaStartupError(step, 'timeout') from None
    except OSError:
        raise MediaStartupError(step, 'launch_error') from None


def media_process(step, args):
    try:
        return subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        raise MediaStartupError(step, 'launch_error') from None


def wait_for_media(step, args, process, deadline):
    ready_deadline = min(deadline, time.monotonic() + 5)
    while True:
        exit_code = process.poll()
        if exit_code is not None:
            raise MediaStartupError(step, 'process_exited', exit_code)
        try:
            media_command(step, args, ready_deadline)
            return
        except MediaStartupError as error:
            if error.step != step or error.reason == 'launch_error' or time.monotonic() >= ready_deadline:
                raise
            time.sleep(min(.1, max(0, ready_deadline - time.monotonic())))


def start_media_attempt(processes, deadline):
    startup_budget(deadline)
    pulse = media_process('pulse_start', ['pulseaudio', '--daemonize=no', '--exit-idle-time=-1'])
    processes.append(pulse)
    wait_for_media('pulse_ready', ['pactl', 'info'], pulse, deadline)
    # A separate silent monitor supplies the muted microphone. Remote audio is never fed back.
    media_command('output_sink', ['pactl', 'load-module', 'module-null-sink',
                                 'sink_name=reel_output', 'rate=48000', 'channels=2'], deadline)
    media_command('silent_input', ['pactl', 'load-module', 'module-null-sink',
                                  'sink_name=reel_silent_input', 'rate=48000', 'channels=1'], deadline)
    media_command('default_sink', ['pactl', 'set-default-sink', 'reel_output'], deadline)
    media_command('default_source', ['pactl', 'set-default-source', 'reel_silent_input.monitor'], deadline)
    display = media_process('display_start', ['Xvfb', ':99', '-screen', '0', '1280x720x24', '-nolisten', 'tcp'])
    processes.append(display)
    wait_for_media('display_ready', ['xdpyinfo', '-display', ':99'], display, deadline)


def stop_media(processes):
    for process in reversed(processes):
        stop_process(process, timeout=2)


def start_media(payload):
    for attempt in (1, 2):
        remaining = capture_remaining(payload)
        deadline = time.monotonic() + (min(15, remaining) if remaining is not None else 15)
        processes = []
        try:
            start_media_attempt(processes, deadline)
            return processes
        except MediaStartupError as error:
            print(json.dumps({'execution_id': payload['execution_id'], 'status': 'media_start_attempt_failed',
                              'attempt': attempt, 'step': error.step, 'reason': error.reason,
                              'exit_code': error.exit_code}), flush=True)
            stop_media(processes)
            capture_remaining(payload)
            if attempt == 2 or error.reason == 'launch_error':
                raise RuntimeError('media_start_failed') from None
        except Exception:
            stop_media(processes)
            raise


def start_recording(root):
    # Keep one low-latency audio stream that is both the source for transcription
    # and enough to recover a partial recording if the worker is interrupted.
    return subprocess.Popen(recording_command(root), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def recording_command(root, *, input_format='pulse', input_name='reel_output.monitor'):
    return [
        'ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
        '-thread_queue_size', '512', '-f', input_format, '-i', input_name,
        '-map', '0:a', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
        '-af', 'aresample=async=1', '-flush_packets', '1', str(root / 'system-audio.wav'),
    ]


class RecordingProgress:
    def __init__(self, root):
        self.files = (root / 'system-audio.wav',)
        self.sizes = [0]
        self.last_growth = [time.monotonic()]

    def sample(self):
        checked_at = time.monotonic()
        for i, file in enumerate(self.files):
            try:
                size = file.stat().st_size
            except FileNotFoundError:
                continue
            if size > self.sizes[i] and size >= 4096:
                self.sizes[i] = size
                self.last_growth[i] = checked_at
        return all(self.sizes)

    def ensure_growing(self):
        self.sample()
        if time.monotonic() - min(self.last_growth) >= 20:
            raise RuntimeError('media_stalled')


class AudioActivity:
    """How long the recorded meeting audio has been quiet, from the growing WAV."""
    THRESHOLD = 400  # of 32767; far above an idle call, far below quiet speech
    HEADER_BYTES = 4096
    MAX_READ_BYTES = 16000 * 2 * 30

    def __init__(self, root):
        self.file = root / 'system-audio.wav'
        self.offset = self.HEADER_BYTES
        self.last_sound = time.monotonic()

    def silent_seconds(self):
        checked_at = time.monotonic()
        try:
            size = self.file.stat().st_size
            end = size - size % 2
            start = max(self.offset, end - self.MAX_READ_BYTES)
            start -= start % 2
            if end > start:
                with self.file.open('rb') as audio:
                    audio.seek(start)
                    samples = array.array('h', audio.read(end - start))
                self.offset = end
                if samples and max(max(samples), -min(samples)) >= self.THRESHOLD:
                    self.last_sound = checked_at
        except (OSError, ValueError):
            # An unreadable sample is not evidence of silence.
            self.last_sound = checked_at
        return checked_at - self.last_sound


def seconds_until(payload, key):
    if key not in payload:
        return None
    moment = datetime.fromisoformat(payload[key].replace('Z', '+00:00'))
    return (moment - datetime.now(timezone.utc)).total_seconds()


async def wait_for_recording(recording, progress):
    deadline = time.monotonic() + 12
    while not STOPPED:
        if recording.poll() is not None:
            raise RuntimeError('recorder_start_failed')
        if progress.sample():
            return
        if time.monotonic() >= deadline:
            raise RuntimeError('media_stalled')
        await asyncio.sleep(.25)
    raise RuntimeError('execution_stopped')


def capture_remaining(payload):
    if 'capture_deadline' not in payload:
        return None
    deadline = datetime.fromisoformat(payload['capture_deadline'].replace('Z', '+00:00'))
    remaining = (deadline - datetime.now(timezone.utc)).total_seconds()
    if remaining <= 0:
        raise RuntimeError('capture_deadline_expired')
    return remaining


async def execute(run, root):
    from playwright.async_api import async_playwright, TimeoutError as PlaywrightTimeoutError
    from providers import prepare_and_join, monitor
    media = None
    recording = None
    recording_ready = False
    caption_capture = video_capture = None
    browser = None
    profile_lock = None
    page = None
    reason = None
    failure = None
    stage = 'media_start'

    async def finish_recording():
        nonlocal caption_capture, video_capture
        ended = time.monotonic()
        if video_capture:
            video_capture.closing = True
        stop_process(recording)
        if caption_capture is not None:
            capture, caption_capture = caption_capture, None
            try:
                await capture.finish(root, ended)
            except Exception:
                pass

        if video_capture:
            video, video_capture = video_capture, None
            if not await video.finish(trim_idle=reason in {'meeting_silent', 'room_empty'}):
                print(json.dumps({'execution_id': run.p['execution_id'], 'status': 'video_unavailable'}), flush=True)

    try:
        capture_remaining(run.p)
        authorize_entry = run.authorize_entry if run.p.get('gce_pilot') is True else None
        if authorize_entry:
            if not os.environ.get('BOT_GOOGLE_CHROME_PROFILE_DIR') or os.environ.get('BOT_GOOGLE_AUTH_STATE_URI'):
                raise RuntimeError('google_auth_profile_invalid')
            await authorize_entry()
        google_state = None
        google_email = os.environ.get('BOT_GOOGLE_ACCOUNT_EMAIL', '')
        google_uri = os.environ.get('BOT_GOOGLE_AUTH_STATE_URI', '')
        google_profile = os.environ.get('BOT_GOOGLE_CHROME_PROFILE_DIR', '') if run.p.get('provider') == 'meet' else ''
        if google_profile:
            from google_auth import lock_local_profile
            stage = 'google_auth_profile'
            if google_uri:
                raise RuntimeError('google_auth_profile_invalid')
            profile_lock = lock_local_profile(google_profile, google_email)
        elif run.p.get('provider') == 'meet' and (google_uri or google_email):
            from google_auth import load_state
            stage = 'google_auth_profile'
            try:
                async with asyncio.timeout(capture_remaining(run.p)):
                    google_state = await asyncio.to_thread(load_state, run.client, google_uri, google_email)
            except TimeoutError:
                raise RuntimeError('capture_deadline_expired') from None
            capture_remaining(run.p)
        authenticated_google = profile_lock is not None or google_state is not None
        stage = 'media_start'
        media = start_media(run.p)
        stage = 'driver_start'
        async with async_playwright() as playwright:
            try:
                stage = 'browser_launch'
                launch_options = dict(headless=False, args=[
                    '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required',
                    '--lang=en-US', '--kiosk', '--window-size=1280,720', '--window-position=0,0', '--start-maximized',
                ], env={**os.environ, 'DISPLAY': ':99', 'PULSE_SINK': 'reel_output', 'PULSE_SOURCE': 'reel_silent_input.monitor'})
                options = dict(locale='en-US', viewport={'width': 1280, 'height': 720},
                               permissions=['microphone', 'camera'], accept_downloads=False)
                if profile_lock is not None:
                    context = await playwright.chromium.launch_persistent_context(
                        google_profile, channel='chrome', chromium_sandbox=True,
                        ignore_default_args=['--password-store=basic', '--use-mock-keychain'],
                        **launch_options, **options)
                    browser = context
                    stage = 'context_create'
                else:
                    launch_options['args'].insert(0, '--no-sandbox')
                    browser = await playwright.chromium.launch(**launch_options)
                    stage = 'context_create'
                    if google_state is not None:
                        options['storage_state'] = google_state
                    context = await browser.new_context(**options)
                page = await context.new_page()
                page.set_default_timeout(2500)
                if authenticated_google:
                    from google_auth import verify_account
                    stage = 'google_auth'
                    try:
                        async with asyncio.timeout(capture_remaining(run.p)):
                            await verify_account(page, google_email)
                    except TimeoutError:
                        raise RuntimeError('capture_deadline_expired') from None
                # Claim before any meeting navigation, status callbacks or join controls.
                if getattr(run, 'defer_claim', False):
                    stage = 'execution_claim'
                    if not await asyncio.to_thread(run.claim):
                        return 0
                stage = 'guest_join'
                remaining = capture_remaining(run.p)
                join_payload = run.p
                if remaining is not None:
                    join_payload = {**run.p, 'admission_timeout_seconds': min(
                        run.p['admission_timeout_seconds'], remaining)}
                # This timer includes admission and callbacks, so a slow status
                # request cannot leave the recorder running beyond server expiry.
                timer = asyncio.timeout(remaining)
                hold = seconds_until(run.p, 'join_not_before')
                try:
                    async with timer:
                        await prepare_and_join(page, join_payload, run.callback, lambda: STOPPED,
                                               diagnostic=run.diagnostic, authenticated_google=authenticated_google,
                                               join_not_before=time.monotonic() + hold if hold and hold > 0 else None,
                                               **({'authorize_entry': authorize_entry} if authorize_entry else {}))
                        capture_remaining(run.p)
                        stage = 'recording_start'
                        recording = start_recording(root)
                        recording_started = time.monotonic()
                        if run.p.get('capture_video') is True:
                            from meeting_video import MeetingVideo
                            video_capture = MeetingVideo(page, run.p['meeting_url'], root, recording_started)
                        if run.p.get('provider') in CAPTION_SOURCES:
                            try:
                                caption_capture = CaptionCapture(page, run.p['provider'], run.p['execution_id'],
                                                                recording_started)
                                caption_capture.start()
                            except Exception:
                                pass
                        progress = RecordingProgress(root)
                        await wait_for_recording(recording, progress)
                        recording_ready = True
                        capture_remaining(run.p)
                        await run.callback('recording', heartbeat_enabled=True)
                        stage = 'recording_monitor'
                        remaining = capture_remaining(run.p)
                        duration = max(0, run.p['max_duration_seconds'] - (time.monotonic() - recording_started))
                        if remaining is not None:
                            duration = min(remaining, duration)
                        until_end = seconds_until(run.p, 'scheduled_end')
                        reason = await monitor(
                            page, run.p['provider'], duration, lambda: STOPPED, recording, progress.ensure_growing,
                            room=run.p.get('meeting_url'),
                            silent_seconds=AudioActivity(root).silent_seconds,
                            report_silence=lambda quiet: run.callback('recording',
                                audio_warning='prolonged_silence' if quiet else None),
                            scheduled_end=time.monotonic() + until_end if until_end is not None else None)
                        if reason == 'execution_stopped':
                            raise RuntimeError(reason)
                except (TimeoutError, RuntimeError) as error:
                    deadline_expired = ((isinstance(error, TimeoutError) and timer.expired())
                                        or (isinstance(error, RuntimeError)
                                            and str(error) == 'capture_deadline_expired'))
                    if not deadline_expired:
                        raise
                    if not recording_ready:
                        raise RuntimeError('capture_deadline_expired') from None
                    if recording.poll() is not None:
                        raise RuntimeError('recorder_exited') from None
                    # A healthy recording reaching its limit is complete: its
                    # uploaded audio must still enter processing and delivery.
                    reason = 'duration_limit'
                await finish_recording()
                # Closing browser is definitive departure. Never click End meeting for everyone.
                await browser.close()
                browser = None
            except Exception:
                # Stop capture before diagnostic or browser shutdown delays.
                await finish_recording()
                # Capture while Playwright, context and browser are still alive.
                if page is not None and stage not in {'google_auth', 'execution_claim'}:
                    await run.diagnostic(page, 'failed')
                raise
            finally:
                if browser is not None:
                    try:
                        await browser.close()
                    except Exception:
                        pass
                    browser = None
    except Exception as error:
        # Never send third-party exception messages: they can contain meeting URLs or DOM text.
        if isinstance(error, RuntimeError) and str(error) in SAFE_DETAILS:
            failure = str(error)
        else:
            failure = stage + ('_timeout' if isinstance(error, PlaywrightTimeoutError) else '_failed')
        event = {'execution_id': run.p['execution_id'], 'status': 'failure_detected', 'detail': failure}
        if stage in {'google_auth_profile', 'google_auth'}:
            event['stage'] = stage
        if failure in GOOGLE_AUTH_PREFLIGHT_FAILURES:
            # Preserve the Cloud Run Job alert filter while reporting the precise code.
            event.update(detail='human_action_required', auth_code=failure)
        if failure in PROVIDER_ACTION_CODES:
            event.update(stage='provider_admission', detail='human_action_required', provider_action_code=failure)
        event.update(failure_metadata(error))
        print(json.dumps(event), flush=True)
    finally:
        stop_process(recording)
        try:
            if media is not None:
                stop_media(media)
        finally:
            if profile_lock is not None:
                os.close(profile_lock)
    if getattr(run, 'defer_claim', False) and not run.claimed:
        if stage == 'google_auth' and failure == 'google_auth_sign_in_required' and not STOPPED:
            try:
                if await run.authorize_entry(handoff=True):
                    return AUTH_HANDOFF
            except RuntimeError:
                # An acknowledgement can be lost after the standby was started.
                # Keep the unclaimed marker for retry until its original deadline.
                return 1
        # Never post a terminal failure against a peer's claim.
        if stage == 'execution_claim':
            return 1
        if not await asyncio.to_thread(run.claim):
            return 0
    if recording:
        if run.p.get('provider') in CAPTION_SOURCES:
            try:
                if not (root / CAPTIONS_FILENAME).is_file():
                    write_unavailable(root, run.p['execution_id'], run.p['provider'])
            except Exception:
                pass
        try:
            await asyncio.to_thread(run.upload, root)
        except Exception:
            failure = failure or 'artifact_upload_failed'
    await run.callback('failed' if failure else 'completed', detail=failure or reason, artifacts=run.artifacts)
    return 1 if failure else 0


def main():
    from google.cloud import storage
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    run = None
    try:
        uri = urlsplit(os.environ['BOT_PAYLOAD_GCS_URI'])
        if uri.scheme != 'gs' or not uri.netloc or not uri.path.strip('/') or uri.query or uri.fragment:
            raise ValueError('invalid_payload_uri')
        client = storage.Client()
        p = read_payload(client.bucket(uri.netloc), uri.path.lstrip('/'))
        gce_worker = os.environ.get('BOT_GCE_PILOT_WORKER') == '1'
        if gce_worker and (
                p.get('gce_pilot') is not True or uri.netloc != os.environ['BOT_BUCKET']
                or uri.netloc != p['output_bucket'] or uri.path != '/' + p['output_prefix'] + 'payload.json'):
            raise ValueError('invalid_pilot_payload')
        run = Run(p, client)
        if gce_worker:
            expired = seconds_until(p, 'entry_deadline') <= 0
            if os.environ.get('BOT_GCE_REPORT_EXPIRY') == '1' and not expired:
                # The queue and private payload must agree before the worker
                # either reports expiration or opens a browser.
                raise ValueError('invalid_pilot_deadline')
            if expired:
                # No room was opened. Retrying this callback with sequence
                # one is safe if poweroff or a network failure interrupts it.
                if not run.bucket.blob(p['output_prefix'] + 'execution.lock').exists(timeout=8):
                    run.callback_sync('failed', detail='meet_worker_queue_expired')
                    print(json.dumps({'execution_id': p['execution_id'], 'status': 'failed',
                                      'detail': 'meet_worker_queue_expired'}), flush=True)
                return 0
        run.defer_claim = (gce_worker and os.environ.get('BOT_GCE_TEAM_ENABLED') == '1'
                           and os.environ.get('BOT_GCE_AUTH_FAILOVER') == '1')
        if not run.defer_claim and not run.claim():
            print('{"status":"duplicate_execution_skipped"}', flush=True)
            return 0
        with tempfile.TemporaryDirectory(prefix='reel-bot-') as directory:
            return asyncio.run(execute(run, Path(directory)))
    except Exception:
        # Only constant error codes reach platform logs.
        print('{"status":"failed","detail":"worker_setup_or_callback_failed"}', flush=True)
        if run and run.claimed:
            try:
                run.callback_sync('failed', detail='worker_setup_or_callback_failed', artifacts=run.artifacts)
            except Exception:
                pass
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
