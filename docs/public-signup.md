# Host Reel with public signup

Public signup supports Reel Recorder and Reel Notetaker in the browser. Each person signs in to their own account. Recorder keeps each account's library private and shares individual recordings through share links. Notetaker stores recordings, transcripts and summaries in the recording owner's account. Public mode uses private in-app notes in place of organization delivery integrations.

## Provision a separate deployment

Create a dedicated Firebase project, web origin, Firestore database, recording bucket, private meeting-state bucket, worker artifact bucket and queues. Enable Google sign-in in Firebase Auth and authorize the web origin. The public and organization deployments should have separate databases, credentials and service identities. Use [the general hosting and worker setup](self-hosting.md) for the common resource setup.

Copy `organization.example.json` to a private deployment file, fill in the new project's values and set `"accountAccess": "public"`. You can omit `allowedEmailDomain`. Leave `googleClientID`, `googleDesktopClientId`, `deliveryServiceURL` and `speechServiceURL` empty or omit them. Set `meetingServiceURL` to the public deployment's meeting API origin and include only your HTTPS web origin in `allowedOrigins`. Render the configuration and deploy the generated Firebase rules with the web client. These rules allow verified Google accounts to create UID-bound recordings and access only their own library.


## Set up the Notetaker backend

Build the [meeting API](../meeting-service/README.md#build-and-configure) and [cloud worker](../meeting-bot/README.md#build-and-deploy) from this repository. Load `.reel/backend.env` on the API. In public mode, each user's Calendar OAuth grant supplies Calendar access. Workspace domain-wide delegation and the standalone delivery service are optional for organization deployments and are unnecessary here. Public mode uses private in-app notes, and the cloud processing job handles transcription.

| API setting | Value |
| --- | --- |
| `RECEIPT_BUCKET`, `RECEIPT_PREFIX` | Private meeting-state bucket and prefix. The API runtime needs object read, create and replacement access. |
| `CALENDAR_TASK_QUEUE`, `PROCESSING_TASK_QUEUE` | Full Cloud Tasks queue names of the form `projects/PROJECT/locations/REGION/queues/NAME`. Use separate queues for scheduling and processing. |
| `INTERNAL_SERVICE_ACCOUNT` | Service account email used for authenticated queue and scheduler requests, and private download signatures. |
| `BOT_JOB_NAME`, `BOT_BUCKET` | Fully qualified Cloud Run Job name and private bucket for worker payloads and artifacts. |
| `MEETING_CLOUD_PROVIDERS` | Enable the providers you test with `google_meet`, `teams`, or `google_meet,teams`. |
| `OPENAI_API_KEY` | Server-side key for transcription and summarization. Store it as a runtime secret. Configure `OPENAI_TRANSCRIPTION_MODEL` and `OPENAI_SUMMARY_MODEL` if your account uses models other than the [API defaults](../meeting-service/README.md#speech-endpoints). |

Give the API runtime permission to enqueue tasks as the internal service account, run the worker job with overrides, and read and write its private payloads and artifacts. Give the internal service account read access to the private artifact objects it signs. Enable the IAM Service Account Credentials API and allow the API runtime to sign blobs as that account. See the [worker guide](../meeting-bot/README.md#dedicated-google-meet-account) for configuring a separate Google Meet bot account. Confirm that the host can admit the bot and that participants have given consent.

Run the Cloud Scheduler request to `POST /internal/calendar/sync` regularly with an OIDC token for the internal service account. Use the exact HTTPS meeting API origin as the token audience. For processing, use a 600-second API timeout, concurrency 1 and a retry window of at least 24 hours with at least 100 attempts and a maximum backoff of 300 seconds.

## Authorize Google Calendar

In the public Google Cloud project, enable Google Calendar API and create a Web application OAuth client. Choose an External audience and add the full HTTPS callback URL, `https://YOUR_MEETING_API/calendar/oauth/callback`, under Authorized redirect URIs. Configure the app's branding, privacy policy and verified domains, then submit the Calendar access for Google's required verification before general signup. The requested Calendar permissions are read-only calendar-list and event access. [Google OAuth verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification)

Set these values on the meeting API.

| Setting | Value |
| --- | --- |
| `MEETING_SERVICE_URL` | Exact HTTPS origin of the public meeting API |
| `REEL_CALENDAR_OAUTH_CLIENT_ID` | Public deployment's Calendar OAuth Web client ID |
| `REEL_CALENDAR_OAUTH_CLIENT_SECRET` | Calendar OAuth client secret, loaded from Secret Manager |
| `REEL_CALENDAR_OAUTH_REDIRECT_URI` | Exact callback URL registered above |
| `REEL_CALENDAR_OAUTH_CALLBACK_ORIGIN` | Optional, staging only. Exact HTTPS origin of a callback relay. Requires `REEL_PUBLIC_STAGING=1` and a valid UID list. `MEETING_SERVICE_URL` stays the API origin. Leave unset for general release. |
| `REEL_CALENDAR_OAUTH_ENCRYPTION_KEY` | A Fernet key stored in Secret Manager, kept stable across service revisions |

Generate the key with `python3 -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'` in a private setup environment. Keep the key and the OAuth client secret on the server. Configure lifecycle cleanup for expired transaction objects under the state store's `calendar-oauth/states/` prefix. Keep the current grant objects under `calendar-oauth/grants/` available while users remain connected and limit retention of obsolete object generations.

## Verify before opening signup

Use a separate staging web origin, meeting API service, private state prefix and worker output. Read the approved test accounts from the isolated public project's Firebase Auth records. Check that each record has a verified email and a linked Google provider, then set `publicStagingUIDs` in the private staging JSON to their exact Firebase UIDs. Set `webBase` and `viewerBase` to the staging web origin, `allowedOrigins` to that one origin, and `notesBaseURL` to its `/notetaker` page.

Render with `scripts/configure-organization.py STAGING_CONFIG --staging-project PROJECT_ID --live-web-origin LIVE_RECORDER_ORIGIN --output-dir STAGING_OUTPUT`. The renderer requires the exact project, separate HTTPS origins and a nonempty UID list. Apply the generated backend environment to the staged meeting API and use the rendered web config only in the staging preview. Before allowing browser traffic, read back the effective runtime project, staging mode and UID set. From an authenticated staging probe, use a real verified Firebase token for a UID absent from the configured list and verify the meeting index and Calendar OAuth start return HTTP 403. The general-release API keeps its original behavior when staging mode and its UID list are omitted.

Register a dedicated Google Calendar Web OAuth client with the exact staging API callback `https://STAGING_MEETING_API/calendar/oauth/callback`. Keep existing Google sign-in clients and the project audience settings for any live Recorder. Configure Calendar OAuth secrets on the staging service and allow only the exact staging web origin. Use Google's test audience only in a project dedicated to testing.

### Deploy the Calendar callback relay

Keep the staging meeting API private. Google returns Calendar consent as a browser form post, and a private Cloud Run service refuses it. Deploy `staging-calendar-callback/` as its own public Cloud Run service. It accepts only `POST /calendar/oauth/callback` and forwards the allowed fields to the private API with a Cloud Run identity token. It then redirects the browser to the staging `/notetaker?calendar_oauth=connected` or `error` page. Every other path returns 404.

1. Create a dedicated runtime service account for the relay, for example `RELAY_SA`. It needs no project roles.
2. Allow it to call only the staging meeting API: `gcloud run services add-iam-policy-binding STAGING_API_SERVICE --project PROJECT_ID --region REGION --member serviceAccount:RELAY_SA --role roles/run.invoker`. Do not grant `allUsers` on the API.
3. From `staging-calendar-callback/`, build with Cloud Build and deploy:

```sh
gcloud run deploy RELAY_SERVICE --source . --project PROJECT_ID --region REGION \
  --service-account RELAY_SA --allow-unauthenticated --max-instances 1 \
  --set-env-vars CALENDAR_CALLBACK_UPSTREAM=https://STAGING_API.run.app,CALENDAR_CALLBACK_AUDIENCE=https://STAGING_API.run.app,CALENDAR_CALLBACK_UI_ORIGIN=https://STAGING_WEB_ORIGIN
```

`CALENDAR_CALLBACK_UPSTREAM` and `CALENDAR_CALLBACK_AUDIENCE` must be the staging API's `run.app` origin. `CALENDAR_CALLBACK_UI_ORIGIN` is the staging web origin. The relay refuses to start if any value is not a bare HTTPS origin.

4. Register `https://RELAY_SERVICE_ORIGIN/calendar/oauth/callback` as the redirect URI of the staging Calendar OAuth client. Set `calendarOAuthCallbackOrigin` in the private staging JSON to `https://RELAY_SERVICE_ORIGIN` and render again. The renderer then emits `REEL_CALENDAR_OAUTH_CALLBACK_ORIGIN` and points `REEL_CALENDAR_OAUTH_REDIRECT_URI` at the relay, while `MEETING_SERVICE_URL` stays the API origin. It rejects the option outside explicit public staging, or when it repeats the web, live or API origin. The API refuses Calendar authorization if the option is set without staging mode and a valid UID list.
5. Verify without a real consent flow:
   - `GET /` on the relay returns 404, and `GET /calendar/oauth/callback` returns 405.
   - A form `POST` with a malformed `state` returns 400.
   - A well-formed but unknown `state` reaches the API (the API logs show an authenticated request) and the relay returns 502.
   - Unauthenticated requests to the staging API still return 403.

Sign in with each test account, connect its Calendar, then choose calendars and explicitly consent to a private test meeting. Verify that only its owner can read the meeting's video, transcript or summary. Switch accounts in the same browser and check that the Recorder library changes to the new account. Test a share link in a signed-out window and disconnect Calendar to confirm that scheduled capture stops and reconnecting requires a new grant. Disconnecting removes Reel's stored grant. Account holders can remove the app from their Google Account's third-party connections to revoke Google-side consent.

Set queue concurrency and service quotas to match the launch budget before the deployment accepts general signup.
