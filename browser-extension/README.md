# Recorder AI & Notetaker AI (Chrome and Edge)

This Manifest V3 extension records the current tab when started from the toolbar. On macOS, the native Notetaker app shows the ordinary meeting-start prompt. On other platforms, the extension adds a prompt on supported Google Meet, Zoom web, and Microsoft Teams meeting URLs. Choosing **Ask to join** in a meeting prompt opens Reel's record page in a new tab and passes the meeting URL in the URL fragment. Reel handles authentication and participant consent before any bot launch.

When signed in to Reel in the browser, Notetaker and the manual meeting recorder can relay a bounded list of calendar event metadata to the extension. In **ask before each meeting** mode, the extension schedules a desktop notification for scheduled or awaiting-consent events. Choosing **Ask to join** opens Reel's participant-consent screen for that event; the notification never approves or launches a bot. **Not now** dismisses the notification. If the browser is asleep at the meeting start, an alert can appear after it wakes while the event is still in progress. The extension does not claim an immediate alert while the computer is asleep. Calendar metadata is held locally for the signed-in account and cleared when the account changes or signs out.

## Install from a Reel deployment

The extension download is built for each configured deployment. Render the organization configuration, then deploy the generated web tree with the Firebase Hosting target mapped to the site's public domain. The renderer writes `web/downloads/reel-meeting-prompt-0.2.8.zip`, linked from both `/record` and `/notetaker`. The ZIP contains the configured extension manifest, including that deployment's `webBase`, and should be distributed only with its matching deployment.

To install, download and unzip the archive, open `chrome://extensions` or `edge://extensions`, enable Developer mode, choose **Load unpacked**, and select the extracted folder. To update an existing install, replace the extension folder with the new archive and use **Reload** on the browser's extensions page.

The public source checkout does not contain a preconfigured ZIP: each organization generates its own package locally. The renderer's versioned archive is part of `web/`, so the standard Firebase Hosting deploy publishes the public/team deployment download at `/downloads/reel-meeting-prompt-0.2.8.zip`.

## Include Google Meet captions in a browser meeting recording

After getting participant permission, join the call and turn on live captions in Meet. In the configured web recorder, opt in for this recording and enter the Meet link or room code. Keep exactly one tab open for that room until you stop recording. The extension reads only new named lines from the English **Captions** region. It does not enable captions, read chat or participant lists, or infer names from attendees. Missing, ambiguous or changed controls can leave some or all speakers unidentified.

The extension buffers up to 1,000 turns and 150,000 characters in memory. Pausing suspends observation. Stopping returns the bounded observations to the requesting recorder for transcript processing. Cancelling or losing the connection drops the buffer. The extension does not write captions to browser storage or send them over the network.

## Record from the toolbar

Choose camera, microphone and audio options. For one tab, select **Set up this tab** and confirm in the pinned recorder. This click lets Chrome open floating controls before capture begins. Allow requested devices. The recorder returns to the selected tab for the countdown. Use the floating controls or reopen the popup to pause, resume or stop.

To switch tabs while recording, select **Record screen or window**, start recording and choose your browser window or entire screen in Chrome’s picker. Use the recorder page or its floating controls to stop.

## Install for manual testing

1. From the repository root, run `python3 scripts/configure-organization.py organization.local.json`. The generated extension is in `.reel/browser-extension` and uses the configured `webBase` for the record page.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Turn on **Developer mode**.
4. Choose **Load unpacked** and select `.reel/browser-extension`.
5. Open a supported meeting URL. Outside macOS, the extension prompt can appear before joining and disappears if the page exposes an active-call control.
6. Remove the extension from the browser's extensions page when finished.

Loading the source `browser-extension` folder also works for development. Recording, meeting prompts, and calendar alerts require a configured copy.

This is an unpacked development extension. It is not installed automatically and has not been published to a browser store. Browser/provider page changes may affect the active-call heuristic. Meeting formats outside the explicit URL allowlist are ignored. A user can dismiss the prompt for that meeting URL for the current tab session.

Run parser, alert-manager, and mocked browser checks with `npm test` from this directory. If Playwright is not available at the adjacent repository path, set `REEL_PLAYWRIGHT_MODULE` to its `index.mjs` file.

## Windows Recorder shortcuts

With the configured extension loaded, open `chrome://extensions/shortcuts` or `edge://extensions/shortcuts`. Assign keys for opening or stopping Recorder, pausing or resuming, and cancelling. To use a shortcut while working in another app, set its scope to **Global** and leave Chrome or Edge running. If another app already uses a shortcut, assign an unused combination.

Press Start in Recorder to open the browser's capture picker. If several Reel windows are recording at once, use the controls of the recording you want to change.

Keep the calendar page open for in-call notices. Once you join a matching call, the extension warns if recording has not started after a minute, if the recorder stops reporting, or if it detects 90 seconds of silence. **Check recording status** opens the meeting in Notetaker AI. If the host denies entry, the lobby times out, or the service confirms an eligible technical failure, you can open the desktop app to choose the call window and confirm participant permission. No notice starts a recording.
