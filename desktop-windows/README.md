# Windows meeting companion

The experimental Notetaker AI Companion uses Electron for account setup, calendar discovery and recording. A native Windows helper identifies the exact meeting window in Chrome. Recordings stay on the signed-in owner’s computer until they choose **Share recording**. Sharing uploads the video and copies a link that anyone with the link can open. Once the transcript is ready, **Share video and transcript** includes it in the same viewer.

The Windows installer adds three entries to Start. **Recorder AI** opens your organization’s screen recorder in its own browser app window. Use it to record a walkthrough and share the link. **Notetaker AI** opens calendar preferences and meeting notes. **Notetaker AI Companion** connects Notetaker AI to your Google calendar, captures scheduled meetings and lists locally saved recordings. Recorder AI and Notetaker AI also support installation from Chrome or Edge.

To capture one app window locally, open **Notetaker AI Companion** and find **Record a window**. Select the window, check its preview and choose whether to include your microphone or highlight clicks. Notetaker AI saves computer audio with the video and omits paused intervals. Turn on **Transcribe recordings locally with Whisper** for automatic transcripts and summaries after saving. First use downloads about 1.1 GB. With this setting off, select **Transcribe recording** on a saved recording to choose local or cloud transcription. Window recording summaries are made on this computer. You can review the recording and transcript before sharing them.

While recording, select **Draw** and switch to the recorded window. Choose a pen, highlighter, or arrow and a color. **Undo** removes the last mark and **Clear** removes all current marks. Select **Done** or press **Esc** to use the recorded window normally again. Pausing also closes the drawing controls. After resuming, select **Draw** again to edit the active marks.

If cloud recording is delayed, goes silent, or stops reporting, a Windows alert opens the status for that meeting on your connected calendar. You can check the status with local recording and attended-call detection turned off. The alert never starts another recording. After a confirmed technical failure, eligible meeting owners can choose **Continue recording on this PC**, confirm participant permission and select the joined call window. This recovery runs transcription locally and sends no attendee copies.

## Build for Windows

Render your [organization configuration](../docs/organization-configuration.md) from the repository root. Configure a Google Desktop OAuth client for the same organization and enable the Google Calendar API. Build on Windows using the official Electron distribution, the .NET Framework compiler and the parameters in [Packaging](PACKAGING.md). Keep the downloaded Google installed-app credential file outside the repository.

In Companion Settings, choose **Computer sound and microphone** under **Automatic meeting audio** to include your voice in attended and scheduled automatic recordings. You can also choose **Computer sound only**. If the microphone is unavailable, check **Settings → Privacy & security → Microphone** in Windows and allow desktop apps to access it.

When you're already in a supported meeting in Chrome or Edge, the companion shows a five-second countdown using your saved audio choice. If you haven't chosen audio in Settings, the prompt waits for you to choose how to record that call. Choose **Record now** to start early or **Skip** to dismiss it. The prompt needs an unlocked Windows desktop and the meeting and system-audio permissions in Settings. You can turn it off or separately allow it for calls outside your selected calendars. The companion leaves your existing browser window open when recording ends.

The app performs the account flow in external Chrome and stores user tokens with Electron's Windows credential encryption. Use the Chrome profile with access to the meeting. Google sign-in and Calendar authorization are separate steps from joining a provider meeting. In Notetaker AI Companion, choose **Join & record** next to a meeting on the selected calendars to start it yourself, even with automatic joining off. **Cancel join** closes Notetaker AI’s dedicated window while it connects. Once capture starts, use **Stop and save recording** to finish early. **Use a meeting link** accepts a direct Google Meet, Zoom or Teams link after you sign in, even without Google Calendar connected. Confirm participant consent for that meeting. Notetaker AI sends the recap to your signed-in account only. Turn on **Include my microphone** for a meeting you start yourself to record your voice as well as system sound. The portable builder creates an unsigned ZIP for testing. For distribution, build the MSIX for each architecture, sign it with your trusted Windows publisher identity and publish its App Installer feed. See [Packaging](PACKAGING.md).

To use the default work calendar in **classic Outlook**, open Outlook with the same email account you use for Notetaker AI. In Notetaker AI Companion, choose **Use work calendar from classic Outlook**, then review your recording permissions. Notetaker AI reads upcoming meetings from that calendar while Outlook is open. Recaps for locally captured Outlook meetings go to your signed-in account. Choose **Use Google Calendar** to switch back.

## Run tests

From the repository root:

```sh
npm --prefix desktop-windows test
```

With Java 21 on `PATH`, verify the explicit share path against local Auth,
Firestore and Storage emulators with:

```sh
npm --prefix firebase/tests run meeting-share-emulator
```

The check uses synthetic identities and generated video; it verifies owner
binding, private library access and playback in the local viewer.

For interactive capture checks, install the pinned dependencies with `npm --prefix desktop-windows/probe ci`. On a logged-in Windows desktop with Node, ffmpeg and ffprobe on `PATH`, run:

```powershell
powershell -File desktop-windows/test-local.ps1
```

The runner checks native window selection and captures a known test window. `native/build.cmd` compiles the production helper and runs its policy checks. `native/build-fixture.cmd` builds the localhost variant for tests. Package only the production `ReelNativeJoin.exe`. System loopback can include other audio playing on the Windows machine.
