# Self-host Reel

Deploy Reel Recorder and Reel Notetaker using your own resources. For cloud features, use your own email domain, Firebase project, and Google OAuth clients. Add your own Notion and Gmail credentials if you enable meeting delivery. Local screen recording on Mac and in the browser works without an account or a cloud deployment.

Keep your deployment configuration outside the public repository. Browser client settings are readable by app users; service-account keys, API secrets and bot authentication sessions must stay in your private secret store. Never put those secrets in the generated client JSON.

A domain name gives Reel a URL. For cloud sign-in and sharing, also provision Firebase Auth, Firestore, Cloud Storage and HTTPS hosting. The meeting APIs, delivery service and cloud recorder are optional workloads.

## Host the recording library

1. Create a Firebase project with Google sign-in, the Storage bucket and the Firestore database you will use. Add each chosen hosting domain to Firebase Auth's authorized domains. Create Google OAuth clients for the desktop platforms you plan to distribute.
2. Copy `organization.example.json` to `organization.local.json`, fill in your values and run `python3 scripts/configure-organization.py`. See the [organization configuration reference](organization-configuration.md) for the fields and generated files.
3. Use the Firebase CLI to map the `reel` hosting target to your Hosting site, then deploy the generated configuration from the repository root. Replace each uppercase placeholder with your own resource name.

   ```sh
   firebase target:apply hosting reel YOUR_HOSTING_SITE --project YOUR_PROJECT
   firebase target:apply storage main YOUR_BUCKET --project YOUR_PROJECT
   firebase deploy --config firebase.local.json --project YOUR_PROJECT --only hosting:reel,firestore,storage
   gcloud storage buckets update gs://YOUR_BUCKET --cors-file=.reel/firebase/cors.json
   ```

   Run `python3 scripts/fetch-web-model.py` before deploying if you want browser camera blur and virtual backgrounds. Firebase Hosting serves Reel Recorder at `/record`, Reel Notetaker at `/notetaker`, the library at `/library` and shared recordings at `/v/<id>`.

4. Sign in with a verified Workspace account in your configured domain. Record and upload a short test, open its share URL from the intended viewer account, and check that participant meeting notes are inaccessible to an unauthorized account. Recording share links remain available to their intended link recipients.

The configuration bundled with the clients contains public settings. Store deployment-owned files, service credentials and tokens outside the source repository. For existing Firebase resources, review the generated rules against the policies for any other apps that share them.

## Build desktop clients and the extension

Build the macOS app after rendering the organization configuration. Use the [Windows packaging instructions](../desktop-windows/PACKAGING.md) with your own installed-app OAuth credentials. The [browser extension](../browser-extension/README.md) is available as unpacked source for Chrome and Edge.

## Add meeting services

Build and deploy the [meeting API](../meeting-service/README.md) as a container service. Deploy the [delivery service](../delivery-service/README.md) to enable the private Notes tab and automatic recaps. Both build-context scripts accept a committed source ref and an empty directory. Set the organization settings from `.reel/backend.env` on each service. The standalone delivery provider sends through delegated Gmail and stores verified notes in a private Notion data source and participant library.

The generated backend settings enable meeting access for every verified account in your configured email domain. For cloud Calendar discovery, your Google Workspace administrator authorizes the deployment's service account for domain-wide delegation of `calendar.readonly`. The [meeting API setup](../meeting-service/README.md#calendar-and-cloud-capture) explains which service needs the credential. Each person then opens Reel Notetaker at `/notetaker`, signs in, saves their calendar selection and chooses per-meeting approval or confirms standing participant consent.

With `MEETING_CLOUD_PROVIDERS=google_meet,teams` and the cloud worker configured, both providers are available throughout that domain. Remove optional cloud-owner pilot lists when opening the service to the whole organization. Domain-wide availability preserves private meeting-note access for the invited participants.

Meeting notes use a short outcome, topic bullets, decisions, actions and open questions. Calendar display names and email local parts provide spelling hints; being invited does not identify a voice. An action owner must match one invited person and be named in a supporting transcript excerpt. Otherwise the notes mark the owner unconfirmed. The original transcript remains available, including recognition errors.

Automatic owner confirmation currently recognizes conservative English assignment phrasing. Other wording and languages can leave an owner unconfirmed even when the transcript contains their name. Notes and action text remain generated summaries, so retain the transcript for verification.

For unattended audio capture, provision a Cloud Run Job, private GCS storage and Cloud Tasks for the [cloud worker](../meeting-bot/README.md). The worker stores the received meeting audio for transcription. Dedicated Google Meet workers support separately approved video capture as described in the [meeting service guide](../meeting-service/README.md). Start with an explicit owner and provider scope. Google Meet can use a dedicated Workspace bot account signed into official Google Chrome. The operator saves Playwright browser state to a private GCS object and the worker verifies the expected signed-in account before requesting admission. Meeting policy, consent and host admission still apply.

