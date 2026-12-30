# Reel cloud meeting worker

A worker opens a visible browser and records received audio after admission. A dedicated Google Meet worker can also capture the meeting tab for approved calendar selections. The separate opt-in diagnostic screenshots below are unchanged. The meeting API processes the saved audio after the worker reports completion. Keep the calendar route scoped to authorized owners and providers. Verify your meeting policies and host admission with an authorized test account before enabling automatic capture.

## Build and deploy

Build from the `meeting-bot` directory. The worker uses a pinned Playwright image, ffmpeg, PulseAudio and Xvfb.

```sh
docker build -t reel-meeting-bot meeting-bot
```

Deploy a Cloud Run Job with task count 1, parallelism 1, retries 0 and an initial 4 CPU, 8 GiB memory and 14,400-second timeout. Recording artifacts use the job's in-memory filesystem before upload. Set `BOT_CALLBACK_ORIGIN` to the exact HTTPS origin of the meeting API. Give the job identity access only to the private GCS payload and artifact paths it needs. Use uniform bucket-level access and set appropriate retention for the deployment.

The API launches a task by setting `BOT_PAYLOAD_GCS_URI` to a private JSON object of up to 64 KiB. Meeting URLs, passcodes and callback tokens stay in the private payload. An example request is:

```json
{
  "execution_id": "618e8480-0ba5-49f4-a949-941a69fb6b98",
  "owner_id": "Firebase UID",
  "provider": "meet",
  "meeting_url": "https://meet.google.com/abc-defg-hij",
  "display_name": "Reel recorder",
  "consent": {"confirmed": true},
  "callback_url": "https://meetings.example.com/internal/bot/status",
  "callback_token": "A_SERVER_GENERATED_RANDOM_TOKEN_OF_AT_LEAST_32_CHARACTERS",
  "output_bucket": "private-example-bucket",
  "output_prefix": "reel-meetings/bot/FULL_SHA256_OF_UID/EXECUTION_UUID/",
  "max_duration_seconds": 3600,
  "admission_timeout_seconds": 300
}
```

Before enabling video, verify the worker identity can create `recording.mp4` under the same private execution prefix as `system-audio.wav`. A suffix allowlist for audio and captions alone will silently leave completed meetings without video. Test a synthetic MP4 larger than 8 MiB with the deployed identity and create-only precondition, then check playback using an authorized reader. Keep read, overwrite and deletion privileges separate.

Recording and admission limits are 1–10,800 and 1–900 seconds, respectively. The API supplies explicit consent and observes authenticated status callbacks with execution identity and sequence number. A create-only GCS execution lock prevents duplicate joining. Audio capture starts after the worker observes admission and stops on provider removal, call end, connection loss, duration limit or termination. The job uploads a mono 16 kHz WAV to the private execution prefix. When approved for video, the dedicated worker also records the admitted Meet tab at 1280 × 720 and 10 fps, including presentations visible in that tab. It stops taking frames on main-frame navigation. It combines the video with the WAV and verifies the H.264 and AAC tracks before uploading a private `recording.mp4`. The WAV remains the source for notes if the optional video fails. Allow at least 4 GiB of free scratch space for a three-hour recording. Existing audio-only recordings stay audio-only. The API processes and delivers notes with the [meeting service](../meeting-service/README.md).

The worker masks Meet’s English translation tip in screenshots without clicking either control. After a silent or empty-room stop, the MP4 may omit an idle tail of at least 90 seconds. The recorder keeps 15 seconds after the last nonzero audio sample, caption or visible camera or presentation activity, whichever is latest. Uncertain activity keeps the tail. The original WAV remains intact.

Guest restrictions, provider UI changes, lobby policies and CAPTCHA can prevent entry. The supported cloud pilot scopes in the calendar API are Google Meet and Microsoft Teams. `BOT_DIAGNOSTICS=1` saves viewport snapshots and body text under the private execution's `debug/` prefix for authorized tests. Those files can contain visible meeting information.

Set `BOT_FAILURE_LOCATION=1` to log the exception type and worker source location separately. This flag alone captures no page content, URLs, exception messages or screenshots.

The worker attempts to enable native live captions after admission and saves bounded speaker/text observations to `captions.json` under the same private execution prefix. Captions follow the platform's availability and meeting policy. Missing controls, missing names, provider changes or capture limits produce an explicit unavailable or partial result while audio recording continues. Caption names are kept as displayed, including presentation labels; participant tiles and calendar order are never used to guess a speaker. Only ordinary media notices with known text can be dismissed automatically. Admission, security and consent gates remain in force.

## Dedicated Google Meet account

### Persistent Chrome profile on an operator-managed host

Run the meeting worker directly on a Linux host with Google Chrome Stable,
Python 3.11 or later, the Python requirements, and the media dependencies from
the Dockerfile. Run Chrome and the worker under the same OS user with access
to the same desktop keyring/session. Use a dedicated local Chrome user data
directory for the bot account:

```sh
profile="$HOME/.config/reel-meeting-bot-chrome"
install -d -m 700 "$profile"
google-chrome --user-data-dir="$profile" https://accounts.google.com/
```

Sign in to the dedicated Google account in Chrome, then quit that Chrome
instance before starting the worker. Set `BOT_GOOGLE_CHROME_PROFILE_DIR` to
that absolute directory and `BOT_GOOGLE_ACCOUNT_EMAIL` to the dedicated
account's email. Leave `BOT_GOOGLE_AUTH_STATE_URI` unset. Keep the directory
on the local filesystem, private to that OS user. Use the same Chrome install
each time the profile is opened.

The worker opens the profile in Chrome Stable and checks the signed-in account
before requesting entry to Meet. The profile stays on that host. One worker
execution can hold the profile at a time. Chrome also enforces its own profile
lock against a concurrently open desktop session. If the Google account needs
attention, wait for the worker to exit, reopen the same profile manually,
complete sign-in, and quit Chrome before the next run. Other meeting providers
continue to use a separate guest browser.

The worker retries an unavailable Google Account page or account indicator once
before entry. Check the execution's auth failure code if verification stops.
`google_auth_sign_in_required` means Chrome reached the Google sign-in service.
`google_auth_account_mismatch` means the visible account indicator could not
establish one matching account. The navigation and indicator failure codes
identify browser verification failures without saving account-page content.

After account verification, a meeting can still request sign-in, human
verification, or consent to another note taker, or disallow automated entry.
The worker reports a separate `provider_admission` diagnosis and stops.
Use the failure code to identify which provider control needs the workspace
operator or meeting host. The worker leaves these controls to the provider.

### Cloud worker state object

Set the worker's `BOT_GOOGLE_AUTH_STATE_URI` to a private `gs://BUCKET/reel-bot-auth/google/…` JSON object and set `BOT_GOOGLE_ACCOUNT_EMAIL` to the matching, dedicated Workspace account. The object contains `schema_version: 1`, `account_email` and a Playwright `storage_state` with cookies and origins. The worker reads a fixed object generation, restores state and checks a visible matching Google account indicator before requesting entry. Missing, expired or mismatched state stops the run. Protect this state as a credential.

`Dockerfile.google-session` builds a temporary setup service with official Google Chrome and a noVNC viewer. Build it for `linux/amd64` with `BASE_IMAGE` set to the worker image you just built or published. Set `BOT_GOOGLE_SETUP_CONFIG_URI` to a private config object in the same `reel-bot-auth/google/` prefix. The config fields are `account_email`, `output_uri` (a separate `.json` object in that bucket and prefix), `expected_generation` (`0` for creation or the current generation for replacement), and `expires_at` (timezone-aware ISO timestamp no more than 15 minutes ahead).

Run the temporary setup service with IAM authentication required, one instance, instance-based CPU and a 900-second timeout. Access its viewer through `gcloud run services proxy`. Sign in to the dedicated account in the normal Chrome window and quit Chrome to trigger collection. The setup process reopens the isolated profile via Playwright, verifies the expected account and exports only Google state to the private destination with a generation precondition. Delete the temporary setup service and config once the export is complete. Give its identity access only to the config object and the intended output object.

## Compute Engine pilot queue

Use the persistent Chrome profile above and install the worker and its dependencies on the dedicated VM. Run `python3 gce_queue.py` as a boot-started service under the same non-root Linux user that completed Chrome sign-in. Use one service with systemd `KillMode=mixed` and a stop timeout that allows audio upload and the final callback. The runner forwards termination to its active worker and waits for cleanup. Set the following in its private environment:

- `BOT_GCE_PILOT_BUCKET` is the dedicated queue bucket. `BOT_BUCKET` is the API's private payload and artifact bucket.
- For a scoped pilot, set `BOT_GCE_PILOT_OWNER_HASHES` to a comma-separated list of SHA-256 hashes of the authorized Firebase UIDs. For the organization deployment, set `BOT_GCE_TEAM_ENABLED=1` on both the API and worker. Restrict queue writes to the meeting API. The worker accepts valid owner hashes from that queue, and the API confirms each execution's eligibility and consent before entry.
- With a verified, independently signed-in overflow VM and `BOT_GCE_TEAM_OVERFLOW_INSTANCE` configured on the API, set `BOT_GCE_AUTH_FAILOVER=1` **only on the primary worker**. It verifies Google sign-in before claiming the execution. An expired session can then wake the overflow VM for the same queued meeting. Both workers must obtain the create-only claim before opening the room. A provider denial or removal never triggers this handoff.
- `BOT_GCE_PILOT_HOST_LOCK` is an absolute path in a private, worker-owned directory. Acquire that file with `flock` when opening Chrome interactively, for the entire browser process lifetime.
- `BOT_CALLBACK_ORIGIN`, `BOT_GOOGLE_CHROME_PROFILE_DIR`, and `BOT_GOOGLE_ACCOUNT_EMAIL` use the worker settings above. Leave `BOT_GOOGLE_AUTH_STATE_URI` unset.

Use the VM's attached identity through Application Default Credentials. It needs queue object list, get and delete in the dedicated queue bucket. In the artifact bucket, scope read to the deployment's payloads and execution locks and scope create to execution locks and capture artifacts. The VM also needs HTTPS access to the meeting API and Google Meet.

On the Meet worker, keep the Chrome profile parent on a private persistent disk with enough space for pending videos. The worker stages verified MP4s in the private sibling directory `.reel-pending-video`, without copying the callback token. The queue checks for pending transfers between meetings and after restart. It waits at least one minute after a retry pass before starting another. An active meeting can delay the next pass. The queue postpones idle shutdown while an upload is pending. Before each retry it checks the original private payload and execution lock and requests fresh authorization from the API. It then uses the same create-only object name. The API confirms the exact size and checksum before the worker removes a recovered file. Unresolved files expire after 24 hours when the queue runs. Deploy the matching meeting API before restarting the workers.

The API publishes a create-only `ready/<execution-uuid>.json` marker with `execution_id`, `owner_hash` and `entry_deadline`. One signed-in profile and one audio capture stack support one room at a time. The consumer starts the live marker with the earliest deadline. A waiting meeting that misses its deadline reports a failure without opening Chrome. The existing create-only GCS execution lock prevents restarts from requesting entry again. The worker checks current consent with the meeting API before opening Meet, before requesting entry, in the lobby and before confirming admission.

Set `BOT_GCE_IDLE_SECONDS` to enable idle shutdown after that many seconds of successful empty queue polls. Enable the API's scheduled queue wake checks before turning this on so a marker published during VM shutdown can start the host again. Grant the worker OS user passwordless sudo only for `/usr/bin/systemctl poweroff --no-block`. A busy or inaccessible queue and an interactive Chrome session suspend the idle countdown. Set a VM run-duration cap to bound cost if worker startup fails.

## Local tests

```sh
cd meeting-bot
python3 -m unittest discover -s tests -v
```

With Playwright and Chromium installed, run the caption tests including the browser fixtures with:

```sh
REEL_BROWSER_CAPTION_FIXTURES=1 python3 -m unittest discover -s tests -p test_captions.py -v
```

Run `PYTHONPATH=. python3 tests/browser_meet_controls.py` for the isolated Meet control fixtures.
