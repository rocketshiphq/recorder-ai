# Deploy the browser apps

| What you want to run | What you need |
| --- | --- |
| Record a screen, window or tab and save it locally at `/record` | An HTTPS static host. No account or API keys. |
| Open Notetaker AI at `/notetaker` | A static deployment shows the entry page and browser recording link. Sign-in, calendar sync, transcripts, summaries and saved meeting notes require configured services. |
| Upload recordings, open a private library and share playback links | Firebase Authentication, Firestore and Cloud Storage, with the generated rules and bucket CORS configuration. |
| Schedule an unattended meeting and get notes | The meeting API, calendar authorization, private storage, queues and cloud worker. Organization delivery also needs the delivery service. |

## Preview on Vercel

1. Import your fork of either product repository into a new Vercel project. Keep the **Root Directory** at the repository root. The included `vercel.json` selects the Other framework preset and publishes `web/`. Leave the build settings at their repository defaults. The initial preview needs no environment variables. [Vercel project configuration](https://vercel.com/docs/project-configuration/vercel-json)
2. Open the deployment URL in a desktop browser. Choose **Recorder AI** at the home page or visit `/record` directly. Allow capture, select a screen or tab, stop the recording and save the video locally.
3. Open `/notetaker` to try its **Record in browser** link. Without configuration, this page offers local browser recording and explains how to enable calendars and saved notes. Deploy the services below to try calendar and note workflows.

Both repositories include the same browser apps. The Vercel project serves web pages and viewer links at `/v/<id>`. Build the Mac and Windows apps separately. For camera blur and virtual backgrounds, append `&& python3 scripts/fetch-web-model.py` to the build command in your fork’s `vercel.json`. This downloads the pinned model into the published directory.

## Enable accounts and sharing

1. Choose a stable HTTPS origin for your site. Create a dedicated Firebase project, register a web app, enable Google sign-in, create the Firestore database and Storage bucket, and add your site's hostname to Authentication → Settings → Authorized domains. Using dedicated resources keeps these rules separate from any existing apps.
2. Copy `organization.example.json` to `organization.local.json`. Set the project ID, public Firebase web API key, Firebase Auth domain, database ID and bucket name from your project. Set `webBase` and `viewerBase` to the same site origin, `viewerPath` to `v`, `notesBaseURL` to the site origin followed by `/library`, and `allowedOrigins` to a list containing that exact origin. Use your verified email domain for team-only sign-in. Omit unused desktop OAuth client IDs and service URLs. For signup by individual Google accounts, follow the [public signup settings](public-signup.md). [All configuration fields](organization-configuration.md)
3. From the repository root, render the browser settings and access policies. Use the Firebase CLI and Google Cloud CLI signed into the account that manages these resources. Replace the uppercase placeholders with the actual resource names.

   ```sh
   python3 scripts/configure-organization.py
   firebase target:apply storage main YOUR_BUCKET --project YOUR_PROJECT
   firebase deploy --config firebase.local.json --project YOUR_PROJECT --only firestore,storage
   gcloud storage buckets update gs://YOUR_BUCKET --cors-file=.reel/firebase/cors.json
   ```

4. Publish the configured client using one host.

   **Firebase Hosting.** Create the Hosting site, then deploy the rendered client from the same checkout.

   ```sh
   firebase target:apply hosting reel YOUR_HOSTING_SITE --project YOUR_PROJECT
   firebase deploy --config firebase.local.json --project YOUR_PROJECT --only hosting:reel
   ```

   **Vercel.** In your Vercel project settings, set the Production environment variable `REEL_ORGANIZATION_JSON` to the JSON contents of the same deployment file and redeploy. The build renders `web/organization.json` for the browser. The client settings are public. Keep service-account keys, OAuth client secrets and transcription credentials in the backend's secret store. Use a separate Firebase project and explicit authorized origin for previews that need accounts.

5. Visit `/record`, sign in, upload a short recording and open it from `/library`. Open the resulting `/v/<id>` link in a signed-out window to verify link playback. Use a second account to check library isolation.

## Enable Notetaker AI

For an organization, deploy the [meeting API](../meeting-service/README.md), [delivery service](../delivery-service/README.md) and [cloud worker](../meeting-bot/README.md) using the [self-hosting guide](self-hosting.md#add-meeting-services). For individual accounts, follow the [public Notetaker setup](public-signup.md#set-up-the-notetaker-backend), including Google Calendar OAuth. Update the service origins in your configuration and redeploy the client. Verify with a consenting test meeting that the worker joins, generates notes and makes them available to the intended account.

## Set up a preview with a coding assistant

Open a checkout of this repository in your coding assistant and paste the following request.

> Help me run the browser app from this checkout. Read vercel.json and this deployment guide. Start with a local-only preview and verify that I can open /record and save a short test clip. Show me how to deploy that preview to my own Vercel project. If I want shared links or meeting notes, explain which Firebase and meeting services I need before creating them.

## Using Lovable

For a Lovable-built site, link to the deployed `/record` or `/notetaker` page so capture and Google sign-in open in a top-level browser tab. To adapt the interface inside Lovable, export the public web source with `git archive --format=zip --output=web-source.zip HEAD:web`, then choose **Import project to Lovable → Upload code**. Lovable rebuilds the imported project and can change its backend and authentication. This repository's Firebase rules, native apps and meeting worker have their own deployment steps. Verify capture, sharing and account isolation on any rebuilt app before using it with private recordings. [Lovable import guide](https://docs.lovable.dev/features/projects/import-project)
