"""Serial GCE consumer for metadata-only Meet dispatch markers."""
from concurrent.futures import ThreadPoolExecutor
import fcntl
import json
import os
import re
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from google.api_core.exceptions import NotFound, PreconditionFailed
from google.cloud import storage
from policy import AUTH_HANDOFF
from worker import Run, check_video_spool, read_payload, video_spool

MARKER_NAME = re.compile(r'ready/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.json')
OWNER_HASH = re.compile(r'[0-9a-f]{64}')

PENDING_VIDEO = re.compile(r'([0-9a-f]{64})-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.mp4')
VIDEO_RETENTION_SECONDS = 24 * 60 * 60

STOPPING = False
handed_off = {}


def stop(_signal, _frame):
    global STOPPING
    STOPPING = True


def run_worker(uri, *, expired=False):
    with subprocess.Popen([sys.executable, str(Path(__file__).with_name('worker.py'))],
                          env={**os.environ, 'BOT_GCE_PILOT_WORKER': '1',
                               'BOT_PAYLOAD_GCS_URI': uri,
                               'BOT_GCE_REPORT_EXPIRY': '1' if expired else '0'}) as worker:
        while not STOPPING:
            try:
                return worker.wait(timeout=1)
            except subprocess.TimeoutExpired:
                continue
        if worker.poll() is None:
            worker.terminate()
        worker.wait()


def read_marker(marker, owner_hashes):
    match = MARKER_NAME.fullmatch(marker.name)
    if not match:
        return
    try:
        if not marker.size or marker.size > 1024:
            raise ValueError
        data = json.loads(marker.download_as_bytes(if_generation_match=marker.generation, timeout=8))
        execution = match[1]
        owner = data['owner_hash']
        deadline = datetime.fromisoformat(data['entry_deadline'])
        if (execution != data['execution_id'] or not OWNER_HASH.fullmatch(owner)
                or (owner_hashes is not None and owner not in owner_hashes)
                or deadline.tzinfo is None):
            raise ValueError
    except (NotFound, PreconditionFailed):
        return
    except (ValueError, KeyError, TypeError):
        remove(marker)
        print('Rejected invalid Meet queue marker', flush=True)
        return
    return deadline, owner, execution


def consume(marker, metadata, output):
    deadline, owner, execution = metadata
    prefix = f'reel-meetings/bot/{owner}/{execution}/'
    claim = output.blob(prefix + 'execution.lock')
    if claim.exists(timeout=8):
        remove(marker)
        return False
    if STOPPING:
        return False
    expired = datetime.now(timezone.utc) >= deadline
    if not expired and execution in handed_off:
        return False
    result = run_worker(f'gs://{output.name}/{prefix}payload.json', expired=expired)
    if result == AUTH_HANDOFF:
        handed_off[execution] = deadline
        return False
    # A previous worker may have died after its immutable claim. Its room
    # cannot be requested again. Unclaimed expiry reports stay queued until
    # the service acknowledges them, including after a worker restart.
    if result == 0 or claim.exists(timeout=8):
        remove(marker)
        return not expired
    return False


def remove(marker):
    try:
        marker.delete(if_generation_match=marker.generation, timeout=8)
    except (NotFound, PreconditionFailed):
        pass


def poll_queue(client, queue, output, owner_hashes):
    pending = []
    seen = False
    for marker in client.list_blobs(queue, prefix='ready/', timeout=8):
        if not MARKER_NAME.fullmatch(marker.name):
            continue
        seen = True
        if STOPPING:
            return False
        try:
            if metadata := read_marker(marker, owner_hashes):
                pending.append((metadata, marker))
        except Exception:
            print('Meet queue marker could not be read; retaining it for retry', flush=True)
    now = datetime.now(timezone.utc)
    for execution, deadline in list(handed_off.items()):
        if deadline <= now:
            del handed_off[execution]
    # Prioritize the nearest live deadline. Refresh the queue after any job
    # so work arriving during a meeting takes part in the next selection.
    pending.sort(key=lambda item: (item[0][0] <= now, item[0][0], item[0][2]))
    for metadata, marker in pending:
        if STOPPING:
            break
        try:
            if consume(marker, metadata, output):
                break
        except Exception:
            print('Meet queue marker could not be processed; retaining it for retry', flush=True)
    return not seen


def retry_videos(client, output, owner_hashes):
    """Retry only verified, consented files from this host, without reopening Meet."""
    directory = video_spool()
    if not directory.exists():
        return
    check_video_spool(directory)
    for pending in sorted(directory.iterdir()):
        if STOPPING:
            return
        if pending.is_symlink() or not pending.is_file():
            continue
        match = PENDING_VIDEO.fullmatch(pending.name)
        if not match and not pending.name.startswith('.partial-'):
            continue
        if time.time() - pending.stat().st_mtime > VIDEO_RETENTION_SECONDS:
            pending.unlink()
            print('Expired private video staging file removed', flush=True)
            continue
        if not match:
            continue
        owner, execution = match.groups()
        if owner_hashes is not None and owner not in owner_hashes:
            continue
        prefix = f'reel-meetings/bot/{owner}/{execution}/'
        try:
            payload = read_payload(output, prefix + 'payload.json')
            if (payload.get('capture_video') is not True or payload.get('gce_pilot') is not True
                    or payload['output_bucket'] != output.name or payload['output_prefix'] != prefix
                    or not output.blob(prefix + 'execution.lock').exists(timeout=8)):
                raise ValueError('invalid_video_recovery')
            Run(payload, client).recover_video(pending)
            print(json.dumps({'execution_id': execution, 'status': 'video_recovered'}), flush=True)
        except Exception:
            print(json.dumps({'execution_id': execution, 'status': 'video_recovery_pending'}), flush=True)


def poweroff_idle_host():
    try:
        subprocess.run(['/usr/bin/sudo', '-n', '/usr/bin/systemctl', 'poweroff', '--no-block'],
                       check=True, timeout=5)
        print('Meet worker idle poweroff requested', flush=True)
        return True
    except (OSError, subprocess.SubprocessError):
        print('Meet worker idle poweroff failed; polling will resume', flush=True)
        return False


def main():
    team = os.environ.get('BOT_GCE_TEAM_ENABLED') == '1'
    owner_hashes = None if team else set(os.environ.get('BOT_GCE_PILOT_OWNER_HASHES', '').split(','))
    host_lock = Path(os.environ['BOT_GCE_PILOT_HOST_LOCK'])
    idle_seconds = int(os.environ.get('BOT_GCE_IDLE_SECONDS', '0'))
    if (not host_lock.is_absolute() or (owner_hashes is not None
            and not all(OWNER_HASH.fullmatch(owner) for owner in owner_hashes)) or idle_seconds < 0
            or not Path(os.environ['BOT_GOOGLE_CHROME_PROFILE_DIR']).is_absolute()
            or not os.environ.get('BOT_GOOGLE_ACCOUNT_EMAIL')
            or os.environ.get('BOT_GOOGLE_AUTH_STATE_URI')
            or os.environ['BOT_GCE_PILOT_BUCKET'] == os.environ['BOT_BUCKET']):
        raise SystemExit('Invalid Meet pilot worker configuration')
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    client = storage.Client()
    queue = client.bucket(os.environ['BOT_GCE_PILOT_BUCKET'])
    output = client.bucket(os.environ['BOT_BUCKET'])
    idle_since = None
    # Interactive Chrome setup must use this same lock. Keep it separate
    # from the profile's own directory lock held by the worker.
    retry = None
    retry_at = 0
    # Media transfers must never block the next room's entry deadline.
    with host_lock.open('a') as lock, ThreadPoolExecutor(max_workers=1) as uploads:
        while not STOPPING:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                idle_since = None
                time.sleep(3)
                continue
            try:
                empty = poll_queue(client, queue, output, owner_hashes)
                if retry and retry.done():
                    finished, retry = retry, None
                    retry_at = time.monotonic() + 60
                    finished.result()
                spool = video_spool()
                if retry is None and spool.exists() and time.monotonic() >= retry_at and any(spool.iterdir()):
                    retry = uploads.submit(retry_videos, client, output, owner_hashes)
                if retry or (spool.exists() and any(spool.glob('*.mp4'))):
                    empty = False
                if idle_seconds and empty and not STOPPING:
                    now = time.monotonic()
                    if idle_since is None:
                        idle_since = now
                    elif now - idle_since >= idle_seconds:
                        if poweroff_idle_host():
                            return
                        idle_since = None
                else:
                    idle_since = None
            except Exception:
                idle_since = None
                print('Meet queue access failed; polling will resume', flush=True)
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)
            if not STOPPING:
                time.sleep(3)


if __name__ == '__main__':
    main()
