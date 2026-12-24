# Configure a Reel organization

Each deployment trusts one verified Google account email domain and one Firebase project. Use a local copy of the example to configure the clients, backend policy, and Firebase rules together. Cloud Calendar discovery also requires Google Workspace domain-wide delegation configured by that deployment's administrator.

For staff meeting and delivery services, set `REEL_FIREBASE_WEB_API_KEY` to the Firebase project’s web API key. Allow the Identity Toolkit API for these server calls. Each request checks the signed-in user’s own ID token with Firebase after signature verification. The services deny access if the check fails. They need no project-wide account lookup role. Verify valid and revoked sessions on a candidate before switching traffic. Public deployments skip this check.

```sh
cp organization.example.json organization.local.json
# Edit organization.local.json with the deployment’s values.
python3 scripts/configure-organization.py
```

The helper runs entirely on the local machine. It also accepts a configuration file outside the checkout and an optional `--output-dir` for staging. The example contains synthetic identifiers and reserved example hosts.

| Fields | Values |
| --- | --- |
| `allowedEmailDomain` | The exact lowercase domain after the @ in a verified account. |
| `projectID`, `bucket`, `authDomain`, `apiKey` | The Firebase project ID, Storage bucket name, Firebase Auth hostname and public web API key for the same project. Enable Google sign-in and authorize the hosting domains in Firebase Auth. |
| `firestoreDatabase` | The Firestore database to use, normally `reel`. The Firebase deployment target must select this same database. |
| `googleClientID`, `googleDesktopClientId` | Google OAuth client IDs for macOS and Windows, respectively. For [macOS](https://developers.google.com/identity/sign-in/ios/start-integrating#get_an_oauth_client_id), create an iOS OAuth client using the bundle identifier you build with in `REEL_BUNDLE_ID`. For [Windows](https://developers.google.com/identity/protocols/oauth2/native-app), create a Desktop app OAuth client. Omit or leave either field empty when that platform is unused. |
| `webBase` | Origin serving the browser recorder at `/record` and the viewer at `/v/<id>`. |
| `tabRecorderURL` | Optional HTTPS URL for the Mac app’s Tab button. Serve the recorder as a top-level page at that path. The app adds `?source=tab`. With no override, the app uses `webBase/record`. |
| `viewerBase`, `viewerPath` | Origin and single path segment used in shared recording links. For standalone Firebase Hosting, use the web origin and `v`. A custom link prefix needs a host that routes those links to the viewer. |
| `legacyViewerHosts` | Optional list of legacy hostnames that should send top-level visitors from `/v/<id>` to the canonical viewer on a different origin. Include any hosting aliases that served old links. Configure the canonical route to serve the viewer before enabling the redirect. |
| `legacyCreateOwnerHashes` | Private map from the lowercase SHA-256 hex of each approved legacy share ID to the lowercase SHA-256 hex of its owner UID. Preserve the existing map when replacing deployed rules. Organization deployments must provide it when enabling `protectedShareUnlock`. An empty map denies new legacy objects and rooms. The renderer includes the map only in Firebase rules. |
| `notesBaseURL` | URL of the library page. Reel appends `#meetings/<id>` for participant notes. Standalone Hosting serves the library at `/library`. |
| `recorderDownloadURL`, `notetakerDownloadURL` | Optional HTTPS pages for the desktop download buttons in the web recorder and library. Without them the buttons open the public Recorder AI and Notetaker AI releases. `recorderDownloadURL` also sets the Hosting redirect for `/download`. |
| `meetingServiceURL`, `deliveryServiceURL`, `speechServiceURL` | HTTPS origins of the optional meeting, delivery and speech APIs. Omit or leave an unused service empty; it receives an inactive `.invalid` endpoint. Browser recording and Firebase sharing do not require these services. |
| `allowedOrigins` | Exact browser origins authorized for the APIs and Storage downloads. Add localhost with its explicit port for local development. |

Run the helper before packaging or hosting a configured build. The web host needs `web/organization.json` alongside its HTML and JavaScript. A host that proxies Reel assets must also serve this JSON from the corresponding asset directory. The Mac build script copies `.reel/organization.json` into the signed bundle. The portable Windows builder packages `desktop-windows/organization.json` and checks that its Desktop client ID matches the external installed-app credentials supplied to the builder. Keep the credentials file outside the checkout.

Set the optional `legacyCaptureRedirectURL` to an HTTPS capture entry on a separate origin when migrating existing Hosting recorder links. The generated Hosting config sends `/record` and `/record.html` there and serves the original capture shell at `/record-local`. If the branded application proxies the original shell, point it to `/record-local` before deploying these redirects. This path also keeps previously saved browser recordings accessible on their original origin.

Use the settings in `.reel/backend.env` for the services. Set `REEL_NOTES_LOCATION_NAME` on the meeting service to name your notes portal in invitation status messages; it defaults to "the meeting library". The generated `REEL_MEETING_ALLOWED_DOMAIN` matches `allowedEmailDomain`, enabling meeting features for all verified accounts in that domain. Optional account and cloud-provider pilot lists and service credentials are separate; omit the domain setting if you intentionally restrict meeting access to `REEL_ALLOWED_EMAILS`. The renderer writes the Firestore and Storage policies and bucket CORS document under `.reel/firebase/`. A dedicated Reel bucket grants access only to Reel paths. For an existing shared bucket, pass `--storage-fragment /private/path/to/other-app.rules` on every render to preserve the other application's rules inside the bucket match. Review the combined policy before deploying to that bucket.

The renderer also creates `firebase.local.json`, selecting that configuration's Firestore database and generated rule paths. Use `firebase deploy --config firebase.local.json --project YOUR_PROJECT` after applying the Hosting target `reel` to your site and Storage target `main` to the configured bucket. Load the unpacked extension from `.reel/browser-extension`; its recorder host permission is generated from `tabRecorderURL` when present, or from `webBase` otherwise. The branded `/recorder/capture` layout also uses `/notetaker/record` for explicitly requested bot entry and `/notetaker` for scheduled meeting notices on the same origin. The extension checks the exact origin and route again at runtime. The renderer also packages the configured extension at `web/downloads/reel-meeting-prompt-0.2.7.zip`. The normal Hosting deploy serves this at `/downloads/reel-meeting-prompt-0.2.7.zip` for the configured deployment.

For a distributed Mac build, set `REEL_BUNDLE_ID`, `REEL_APPCAST_URL`, and `REEL_SPARKLE_PUBLIC_KEY` explicitly. An unconfigured build uses `org.reel.app` and disables automatic updates. An existing deployment should preserve its bundle identifier, signing identity, update URL and signing key to keep permissions and update trust intact.

The generated client configuration is readable by app users. Put API secrets, service-account keys and private provider credentials in the deployment’s secret store. A checkout without a generated configuration supports local recording on macOS and in the browser. Cloud sign-in and the Windows companion’s account-dependent automatic meetings require a configured deployment.

During a staged organization rollout, set `allowOlderPublicUploads` to true only alongside `protectedShareRules` and `protectedShareUnlock`. This permits older authenticated owners to create and maintain ordinary unmarked uploads. It excludes keyed paths, expiry changes and overwrites of protocol-marked files. Older clients must use the updated web app for password protection. Omit the flag after desktop adoption.
