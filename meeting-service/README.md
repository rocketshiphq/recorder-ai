# Reel meeting API

The Flask service provides Firebase-authenticated meeting metadata, Calendar discovery and meeting capture scheduling. It also provides transcription and summarization endpoints and can process recordings from a Cloud Run Job.

## Build and configure

From the repository root, stage a committed revision in an empty directory and build its Docker context.

```sh
context=$(mktemp -d)
./meeting-service/build-context.sh HEAD "$context"
docker build -f "$context/meeting-service/Dockerfile" "$context"
```

The image uses the hash-locked dependency file in `delivery-service/requirements.txt`. Load the organization settings from `.reel/backend.env`. `GET /health` is the service health check. The generated `REEL_MEETING_ALLOWED_DOMAIN` grants meeting access to verified Firebase accounts whose exact email domain matches `REEL_ORGANIZATION_DOMAIN`. For a restricted pilot, omit `REEL_MEETING_ALLOWED_DOMAIN` and configure `REEL_ALLOWED_EMAILS` with the allowed comma-separated account addresses. Neither setting accepts a Firebase token from another project. Set `RECEIPT_BUCKET` to a private GCS bucket and `RECEIPT_PREFIX` to its meeting-state prefix. The runtime needs object read, create and replacement on that prefix. `GET /meetings` reads the caller's index, `POST /meetings` updates metadata, and `DELETE /meetings/<id>` removes that user's index entry. Recording media stays in its own storage. The optional `/notion/preview` and `/notion/deliver` routes also use `NOTION_TOKEN` and `NOTION_DEFAULT_DATA_SOURCE_ID` for their configured private Notion destination.

## Calendar and cloud capture

- Set `GOOGLE_CALENDAR_CREDENTIALS` to the path to a secret-mounted Workspace service-account JSON with domain-wide delegation for `calendar.readonly`.
- Set `MEETING_SERVICE_URL`, `INTERNAL_SERVICE_ACCOUNT` and `CALENDAR_TASK_QUEUE`. Schedule authenticated calls to `POST /internal/calendar/sync` using that service account and the service URL as audience. The service uses Cloud Tasks to dispatch due occurrences.
- `MEETING_CAPTURE_PROVIDER=desktop` keeps desktop capture as the default. Configure `BOT_JOB_NAME`, `BOT_BUCKET` and `MEETING_CLOUD_PROVIDERS=google_meet,teams` to enable cloud joining for both providers. Leave `MEETING_CLOUD_OWNER_EMAILS` and `MEETING_GOOGLE_CLOUD_OWNER_EMAILS` unset for organization-wide availability. Those optional lists narrow a pilot to specific accounts. See the [worker instructions](../meeting-bot/README.md).
- Each member signs in, opens Calendar in Reel Notetaker at `/notetaker`, chooses which Google calendars to use, saves the selection, and selects per-meeting or standing consent. The chooser lists calendar names and only saved calendars are searched for events. A newly shared calendar must be selected before Reel uses it. These connections are required even when the desktop app is installed. Cloud calendar discovery currently uses Google Calendar, including Teams links in its invitations; Outlook and Apple Calendar are native desktop connections. The scheduler cycles through all connected owners in bounded pages. It does not enroll accounts or grant consent on their behalf.
- With standing recording consent, supported scheduled meetings use the visible cloud participant even when a Mac is online. Per-meeting approval remains required in ask mode. Before dispatch, an owner can choose manual desktop recording for one occurrence through `POST /calendar/meetings/<event_id>/manual-desktop` with `recording_enabled_by_user: true`. This stops that account’s scheduled join and requires the user to start recording separately. Existing active reservations retain ownership. Self-hosted deployments can restore the previous readiness policy for legacy clients with `REEL_LEGACY_DESKTOP_FIRST=1`.
- Calendar status reports `audio_warning: prolonged_silence` after 90 seconds of quiet and clears it when sound resumes. Recording continues during the warning. Owners can request a five-minute playback URL at `GET /calendar/meetings/<event_id>/artifacts/audio` when `audio_available` is true. The URL is bound to the stored WAV generation.
- Organization-wide access enforces the configured provider and owner restrictions and requires a current occurrence on a connected calendar in every capture mode. Direct `/transcription` and `/summary` access remains separately controlled by `REEL_SPEECH_ALLOWED_DOMAIN` matching the organization domain or by `REEL_ALLOWED_EMAILS`; cloud processing uses its internal authorized path.
- For cloud post-processing, set `PROCESSING_TASK_QUEUE` to a dedicated queue and supply the [standalone delivery settings](../delivery-service/README.md) and speech provider configuration. Give the service access to the private bot artifact prefix and the delivery receipt prefix. Use a 600-second Cloud Run timeout, concurrency 1 and a processing queue with at least 100 attempts, a 24-hour retry duration and a maximum 300-second backoff to accommodate the 660-second processing lease.

The cloud worker records audio by default. Video for the dedicated Google Meet workers requires separate approval. The bot callback binds the audio to its GCS generation before processing. Transcription proceeds in five-minute chunks. Transcripts become available before summarization and delivery. Exact digital silence is skipped. Captures with no usable meeting content or an overlong transcript stay available for review. Their automatic recaps are held. Recorded participant consent and provider admission are required before cloud capture. Existing executions with an MP4 remain supported for audio recovery and playback.

Verify participant consent for video and shared screens and deploy compatible workers on both hosts before enabling video. For individual grants, set `MEET_VIDEO_SCOPES` to a comma-separated list of `calendar_runtime.video_approval_key(owner, config)` values. A changed selection needs a new grant. An exact shared occurrence can use its organizer's grant when another request wins the claim.

For an internal organization with standing video approval, `MEET_TEAM_VIDEO_DEFAULT=1` enables video on selected, approved Google Meet calendars regardless of which team member wins the claim. Public and manual recordings are excluded. Before switching an existing deployment, check future occurrences for older audio-only choices and carry them over with `save_video_preference`. Any invitee's saved audio-only choice takes precedence for that occurrence. The bot checks again at entry. Unset the flag to restore individual grants. Recording access and verified-attendee delivery stay unchanged. Partial captures stay private.

Cloud Google Meet and Teams recordings also attempt to retain native live caption speaker labels in a private `captions.json` sidecar. The callback binds that file to the execution and object generation. Caption text is matched conservatively to the audio transcript; the higher quality audio recognition text is retained. Repeated phrases, conflicting speakers and unmatched speech remain unknown. Transcripts, participant notes and exports state whether identification is complete, partial or unavailable. Caption observation and interpolated transcript times are approximate.

Speaker names are platform display labels, not proof of an email identity. They never determine who receives notes or can access a meeting. Summaries receive labelled dialogue only from the internal capture pipeline. A first-person task can acquire an owner only with an explicit commitment in one matched turn and an unambiguous invited-person match. Public summary callers cannot submit trusted speaker labels. Caption capture failure preserves the recording and unnamed transcript. Older recordings and local recordings without caption evidence cannot acquire verified names from the invitation list alone. No stored voice profiles or additional bot vendor are required.

### Recordings and recaps

For team-organized, calendar-backed Google Meet calls, Notetaker can deliver the actual desktop recording or cloud audio to attendees whose addresses appear in the Google Workspace Meet audit report. Drive files receive individual reader permissions and Drive sends each recipient an invitation. Calendar invitees, including people who missed the call, receive the separate summary email through the [delivery service](../delivery-service/README.md). Anonymous attendees and unsupported organizers or providers have no verifiable email for a recording copy.

Use the existing domain-wide delegated service account with `admin.reports.audit.readonly` and `drive.file`. Set `GDRIVE_IMPERSONATE_EMAIL` or `MEETING_DIRECTORY_ADMIN` to the Workspace member authorized to read Meet audit events. The recording owner's Drive is used for the private copy. Set `BOT_GOOGLE_ACCOUNT_EMAIL` on the meeting service to match the worker account. List any other bot or room accounts in `MEETING_ATTENDEE_COPY_EXCLUDED_EMAILS`. If external sharing is restricted by Workspace, recipients whose access is rejected appear as unresolved. Keep `MEETING_ATTENDEE_COPY_BUCKET` private when configured. It defaults to `BOT_BUCKET` or `RECEIPT_BUCKET` and needs object access under `reel-meetings/attendee-copy/`. Use an object expiration rule for uncompleted desktop uploads under that prefix. Finished uploads are removed after the Drive copy is confirmed.

The cloud queue and signed-in desktop app can recheck delayed attendance for up to 24 hours, with increasing backoff. Each saved take retains one Drive file and confirmed reader grants across retries. The owner can see confirmed and unresolved delivery counts. Recording delivery is independent of transcription and recap generation.

### Dedicated Meet VM pilot

Keep the existing calendar, provider and Cloud Run settings in place. Configure these meeting API settings for the Compute Engine pilot:

- `BOT_GCE_PILOT_OWNER_EMAILS` contains the exact authorized calendar owner email addresses, comma-separated.
- `BOT_GCE_PILOT_EVENT_IDS` optionally narrows routing to exact occurrence IDs from the meeting API, comma-separated. Set this for testing with a team owner and two synthetic occurrences.
- `BOT_GCE_PILOT_INSTANCE` is the single dedicated VM resource in the form `projects/PROJECT/zones/ZONE/instances/INSTANCE`.
- `BOT_GCE_PILOT_BUCKET` is a private queue bucket distinct from `BOT_BUCKET`.

The existing calendar eligibility, consent, desktop preference and shared-occurrence claims apply before the API can start the VM. Only a selected owner's Google Meet execution uses this route. The API runtime identity needs `compute.instances.get` and `compute.instances.start` on the one VM and create access under the queue's `ready/` prefix. It uses the execution UUID as the Compute Engine start request ID. A definitive start denial produces no ready marker. An ambiguous response can leave the same execution waiting for the host, with an entry deadline of at most 20 minutes. Start requests and queue objects carry only execution metadata. The private payload and artifacts use `BOT_BUCKET`.

Set the VM's maximum run duration and stop termination action before enabling the pilot. Schedule synthetic tests far enough apart for the serial worker to finish and flush audio. To disable new pilot routing and revoke outstanding entry checks, remove the pilot owner list. To revoke specific pending pilot entries, remove their IDs while leaving the exact occurrence list populated. Let active recordings finish or stop the VM through its existing operational controls. See the [worker setup](../meeting-bot/README.md#compute-engine-pilot-queue).

### Team Google Meet worker

Set `BOT_GCE_TEAM_ENABLED=1` on the meeting service and dedicated queue worker once the worker supports team routing. The service uses the same `BOT_GCE_PILOT_INSTANCE` and `BOT_GCE_PILOT_BUCKET` settings. It routes eligible calendar-backed Google Meet occurrences on a private organization deployment with matching `REEL_MEETING_ALLOWED_DOMAIN` and `REEL_ORGANIZATION_DOMAIN`. Team routing replaces the pilot owner and occurrence filters for new dispatch. Keep `google_meet` in `MEETING_CLOUD_PROVIDERS` and remove any provider owner lists intended only for the pilot. Existing calendar selection, standing consent or per-meeting approval, opt-outs, desktop capture preference, and duplicate protection still apply.

The API writes the private queue marker before requesting a host start. Keep the authenticated per-minute `/internal/calendar/sync` job running so it can wake the host if a marker arrives during idle shutdown. In team mode the API runtime also needs object listing on the queue bucket and object read access for execution locks in the private bot output prefix. The VM handles one meeting at a time. An overlapping invitation can wait until the worker is available, and its status records an entry failure if the entry window closes first. Remove `BOT_GCE_TEAM_ENABLED` and the pilot owner list from the API to disable new GCE routing and revoke pending GCE entry authorization.

An optional `BOT_GCE_TEAM_OVERFLOW_INSTANCE` can name a different VM in the same project in the form `projects/PROJECT/zones/ZONE/instances/INSTANCE`. Give the API runtime permission to get and start that VM. Set up its own authenticated Chrome profile and configure it to consume the same private queue and output bucket. Calendar sync wakes the overflow VM when the primary is running, one worker has an active execution, and an eligible meeting for a different room has waited at least a minute. Each VM handles one meeting at a time. Both use the same execution lock before opening a browser, so switching on overflow does not create an extra recording for a shared invitation.

For a deployment with overflow capacity, verify that `BOT_GCE_TEAM_OVERFLOW_INSTANCE` is present on the revision serving traffic after each rollout. A `Meet queue entry expired` warning identifies the execution, its original deadline, and whether that revision had valid overflow configuration.

### Coordinate desktop recording across Macs

Set `REEL_DESKTOP_CLAIMS=1` on an organization-wide desktop deployment to coordinate eligible meetings from the users’ selected Google calendars. Use an empty `MEETING_CLOUD_PROVIDERS` setting for desktop-only capture. The first eligible Mac reserves the occurrence before opening the meeting and confirms the claim immediately before capture. A setup failure can release its claim if no recording started. A lost reservation expires so another Mac can try. A claim that made it to recording prevents duplicate capture for that occurrence.

Deploy the meeting API and update the recording Macs before enabling claims. Turn off automatic joining on any Mac that still runs an older release. Drain in-progress captures before switching between cloud capture and coordinated desktop capture. Verify a shared invitation with two updated Macs before enabling the setting for the team. For teams using this mode, calendar meetings without a verified server occurrence need manual capture. Recap delivery still uses the organization’s calendar invitees and existing delivery deduplication.

## Speech endpoints

`POST /transcription` accepts mono PCM16 16 kHz WAV via multipart upload (up to 600 seconds and 20 MiB) and a language code. `POST /summary` accepts up to 200,000 characters of transcript and optional title and attendee data. Audio is held in memory for the request. These routes send meeting content to OpenAI and require `OPENAI_API_KEY` on the server. The transcription default is `gpt-transcribe`. Standalone deployments can set `OPENAI_TRANSCRIPTION_MODEL`. To share the selection across speech and cloud processing services, mount the latest version of the same secret in each service and set `OPENAI_TRANSCRIPTION_MODEL_FILE` to its path. The service reads the file on every transcription request. If the file is configured but missing or invalid, transcription returns an error. Choose a model that supports the existing multipart transcription fields. The HTTP response preserves the legacy `engine` label and returns the model used in `model`. Cloud processing records that model per audio chunk. The client expects `OPENAI_SUMMARY_MODEL=gpt-6.1-sol`.

For a separate speech deployment, set `REEL_SPEECH_ALLOWED_DOMAIN` to the configured organization's domain to allow verified users in that domain on the speech routes. Scope its runtime to the speech API secret. A separate pool with concurrency 1 and a 240-second request timeout keeps speech requests from blocking Calendar operations.

## Local tests

From the root, in a Python environment with the locked dependencies and pytest:

```sh
PYTHONPATH=. python -m pytest meeting-service
```

### Protected sharing deployment

Set `protectedShareUnlock` in the deployment configuration and point `protectedShareServiceURL` at the canonical HTTPS viewer origin. Route `/protected-share/*` on that origin to a dedicated gateway with private ingress. The edge replaces `X-Reel-Client-IP` with the observed address and injects `X-Reel-Share-Edge` using the gateway's `REEL_PROTECTED_SHARE_INGRESS_TOKEN`. The gateway requires the Firebase project, recording bucket, named Firestore database, dedicated signing service account, and a Fernet key in `REEL_PROTECTED_SHARE_MEDIA_SECRET`. Use an identity scoped to the recording data, the private attempt-counter bucket, the active-room database, and signing with that service account. Keep passwords, cookies and tokens out of edge logs.

The gateway checks 20 attempts per minute per IPv4 address or IPv6 /64 before reading recording metadata. It caps in-flight or unsuccessful checks at 240 per recording per five minutes. A successful check releases its shared reservation for the same window. Unlock derives the key from the current public stub and validates the active Firestore room. It issues a scoped Secure, HttpOnly cookie and a Firebase grant expiring within 15 minutes or at recording expiry. The browser keeps the guest Firebase session in memory. Comments use the viewer's existing verified Google account. Safari users whose embed blocks the media cookie can open or copy the canonical viewer link.

The gateway checks the active room, public stub and expiry on each media request. It serves MP4 ranges, metadata and transcripts, rewrites HLS playlists, and sends an attachment response for an explicit download. Media already delivered or cached by a viewer cannot be recalled. An in-flight response is authorized at the start of its request. Later ranges and playlist requests must pass authorization again.

Stage the gateway separately and verify the actual HTTPS viewer and its legacy host redirect first. Render with `protectedShareUnlock` enabled, `protectedShareRules` disabled, and the existing `legacyCreateOwnerHashes` in organization deployments. Publish the interim Firestore rules before distributing compatible publishers so they can write active-room pointers. This keeps the current direct-read and upload rules during adoption. Verify owner publishing and changing access, expiry and deletion on the installed web, macOS and Windows versions. During the cutover, require every publisher to upgrade before switching on `protectedShareRules`. Existing public links continue to read as before. After activation, older apps cannot add or overwrite recording objects or change expiry. Publish the compatible versions and communicate the update requirement before switching rules. Confirm that published password-protected shares all have an active-room pointer and that keyed objects and expired public objects have no Firebase download tokens. Repeat this inventory immediately before activation. If any older protected share cannot be migrated safely, postpone activation.

The updated publishers attach a fresh protocol marker to Firebase writes. The gateway atomically scrubs Firebase download tokens and applies expiry on protected transitions. Publish protection only after both direct Firebase surfaces deny a viewer without a valid grant in staging. Keep the rollout off until the exact viewer and gateway route, deployments, object inventory, and media capacity and retention have been verified. Store attempt counters in a bucket with automatic expiry and configure Firestore TTL for viewer grants. Keep the last working secure gateway revision available. If activation fails, restore that revision while preserving the active-room records and the rules that deny direct protected reads.

### Shared Recorder web transcripts

Run `shared_transcripts:app` as a separate private Gunicorn service with one request per instance, ffmpeg, the speech service model configuration and `RECORDING_BUCKET`. Set a 550-second worker timeout and a 600-second Pub/Sub push acknowledgement deadline. Give only the trigger identity permission to invoke it. Subscribe to Storage OBJECT_FINALIZE notifications for `reel/v/r2` with payload NONE. Scope the worker to read MP4 files and manage only meta.json, transcript.json and transcript.txt under that prefix. It needs no list permission.

After verifying an automatic synthetic upload, enable `sharedRecorderTranscription` in the web organization configuration. Eligible shares are completed, untrimmed web MP4 recordings with an owner-bound ID and no password or expiry. Unshared recordings stay local. Approved historical backfills use the current meta.json generation and an explicit `backfill=true` message attribute. Do not enqueue private, opted-out or incomplete recordings.

The worker writes transcript files before changing status, checks object generations, and retries provider failures through Pub/Sub. Monitor `transcript_exhausted` and subscription backlog age. To roll back, turn off the web flag before draining the queue. Preserve completed transcripts.

### Direct bot invitations

Set `BOT_GOOGLE_ACCOUNT_EMAIL` to the dedicated bot address and list opted-in calendar owners in `MEETING_INDEPENDENT_BOT_OWNERS` (comma separated). When an owner declines but the bot is separately invited and has not declined, the cloud bot can still request admission. This requires standing recording approval on the selected calendar and a supported meeting link. The scheduler checks the current invitation again before dispatch. This exception never authorizes desktop entry.

### Reviewing a recorded meeting

For an approved, scheduled Google Meet, the calendar owner can switch that occurrence to audio only before dispatch. This setting cannot authorize a new calendar or a recording that lacks consent.

Open a meeting and choose Play video or Play audio. Select a transcript passage to seek or select text to create a separate clip (0.25–300 seconds, up to 64 MiB). Live caption revisions provide approximate word timing. Older transcripts use estimates within each passage. Skip silence uses quiet intervals measured from new recordings and transcript gaps for older meetings. Neither changes the saved media.

Bookmarks are private. Timestamped comments are visible to people with access to the recording. Owners can grant or revoke full recording and clip access separately. Recipients must sign in with an allowed verified account. Copying a link does not grant access. Revocation stops new access through that link. Previously issued media URLs can last five minutes, and existing downloads and Drive permissions are independent.

Deploy the meeting API before the player and capture workers. Include player dependencies in hosting builds (web/meeting-player.js and library.css). Proxies with a fixed module list can bundle the player into library.js. Clip creation needs FFmpeg and FFprobe, signed read access to the original generation and private object storage under the receipt prefix.

### Reviewing transcript wording and speakers

The owner can compare a caption discrepancy, correct a turn, rename a speaker throughout the recording, and regenerate a private recap. The original recording, original transcript, shared copies and delivered recap stay intact. Action links need a unique supporting quote. Without observed word times they seek to the passage start. A display name supplied by the browser or edited by an owner cannot establish a verified task owner or grant access.

The authenticated browser meeting path can request approximate timed turns with `timed=true`. With the optional extension, enable captions in the selected Meet and opt into caption capture for that recording. Browser caption labels are display hints. The microphone and remote audio may be mixed. Without captions, local speaker grouping estimates speaker changes from the audio. Overlaps, short replies and noisy speech can remain unknown. It does not identify a person by their voice.

For the Linux amd64 Python 3.11 image, build with `--build-arg INSTALL_TURN_MODELS=true` and set `MEETING_TURN_MODELS=/opt/meeting-turns` at runtime to enable offline analysis. The installer checks the hashes of the sherpa-onnx releases of pyannote segmentation 3.0, 3D-Speaker CAM++ and NeMo English Conformer CTC small. The second recognition pass is used only for timing. No additional service receives audio. Without the models, timing falls back to caption observations and text length.

For multi-instance browser transcription, mount a dedicated Fernet key as `MEETING_TURN_SESSION_KEY`. Otherwise each process has an ephemeral key. Only intermediate requests return an encrypted continuation scoped to the authenticated user and the random recording session. It expires after 30 minutes. The browser keeps this in memory, and no voice vectors go into saved recordings, transcripts or notes. Changing instances without a shared key or resuming after expiry can interrupt speaker numbering.

Set `MEETING_VOCABULARY` privately to a JSON array of up to 20 recognition hints (80 characters each). Terms are sent to the existing speech provider for every recording in this deployment. Use the browser's per-recording terms for sensitive names. Hints can improve recognition but never trigger automatic replacement. `REEL_PRIVATE_RECAP_ALLOWED_DOMAIN` can match the configured organization domain to enable private regeneration on a separate meeting service for owners already authorized to use the organization's speech service. It does not enable other speech routes.

### Incomplete Google Meet captions

Ordinary recordings retain the speech transcript when the caption words differ. Named turns need supporting caption matches. A single very short recognition fragment can still use a substantially fuller caption feed. When local turn models are installed, audio timing keeps partial transcripts synchronized without stretching the last sentence through a silent ending.

The meeting service requests `admin.directory.user.readonly` for invitee names. Prefer this scope. If the same internal service account already has the broader delegated `admin.directory.user` scope instead, `MEETING_DIRECTORY_EXISTING_USER_GRANT=1` explicitly selects it for these lookups. The token is write-capable. The lookup issues only individual user reads for missing internal invitees and never retries with broader access. This setting does not grant permissions or change organization enrollment.

For an internal deployment with an existing Slack recap bot, set `MEETING_SLACK_ROSTER_FALLBACK=true` to look up missing calendar invitee names by exact workspace email after the directory lookup. Only eligible internal invitees are checked. This read-only lookup never opens a DM. Speaker credits and tentative suggestions alone never assign a personal task or grant recording access.
