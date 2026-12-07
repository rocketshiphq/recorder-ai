# Recorder AI

Record a bug in one browser tab, narrate a slide deck, or show someone how to use an app. Save the MP4 on your computer. Connect your own Firebase project when you want to send a link that opens at the exact moment you’re talking about.

[Download for Mac](https://github.com/rocketshiphq/recorder-ai/releases/latest) · [Build for Windows](desktop-windows/PACKAGING.md)

[![Deploy the browser recorder to Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Frocketshiphq%2Frecorder-ai&project-name=recorder-ai&repository-name=recorder-ai)

[Set it up with a coding assistant](docs/web-deployment.md#set-up-a-preview-with-a-coding-assistant)

[Recording features](#from-recording-to-playback) · [Platforms](#choose-your-recorder) · [Cost and privacy](#cost-and-privacy) · [Get started](#get-started) · [Updates](#updates-and-source) · [Self-hosting guide](docs/self-hosting.md) · [Docs and license](#documentation-and-license)

![Recorder AI browser recording setup with screen, microphone, and camera controls](docs/images/recorder-ai.png)

## From recording to playback

### Choose what appears in the clip

In desktop Chrome or Edge, choose a tab for a website demo, a window for a single app, or your whole screen to move between apps. To show just part of a spreadsheet, choose **Area** and select the region to capture. **Camera only** records a message without sharing your desktop.

Check your camera framing and microphone level before starting. Include narration, computer sound where the browser offers it, both, or neither. You can add a camera bubble to a screen recording and choose its size. Hosts can also enable blur and virtual backgrounds by installing the camera-effects model. [Browser deployment guide](docs/web-deployment.md)

### Point things out while you record

Set a countdown, then pause and resume while you find the next window. **Restart** discards a take and starts again with the same capture selection. **Cancel** discards it. Use **Draw** in the browser’s screen-capture preview to underline a value, point an arrow at a button, or put a rectangle around an error. Undo a mark or clear the drawing before continuing. On Mac, you can also highlight mouse clicks and use configurable recording shortcuts.

### Trim and transcribe a walkthrough

After you stop, download the original MP4 from **Local recordings**. Use **Import MP4** to bring an existing video into your local library. If the introduction ran long, use **Trim** to choose where shared playback starts and ends. You can change the range later and keep the original file.

Browser transcription runs Whisper on your device. Its first run downloads about 1.1 GB of model files. On Mac, Recorder uses Apple’s on-device speech recognition. It can also generate a title, summary and chapters from the transcript. On a compatible Mac with Apple Intelligence available, it uses Apple’s on-device model. Otherwise it builds the summary from the transcript text.

### Share the moment someone needs

With cloud sharing configured, upload a clip and copy its playback link. A viewer can change speed or copy a link to the current timestamp. When a transcript is present, they can search it, click a line to jump to the demonstration, turn on captions or save the transcript as text or subtitles. Shared recordings can also show chapters, timestamped comments and reactions when available.

Your signed-in library lets you search recordings, put them in folders, pin the ones you use often and archive older clips. The library is private to your account. An ordinary playback link can be opened by anyone who receives it. Add a password or an expiration time under **Sharing** when you need to limit access.

## Choose your recorder

| Where you work | How to record |
| --- | --- |
| **Mac desktop** | Download the universal Mac installer. Use the native recorder for screen, window, area or camera capture, click highlighting and on-device transcript summaries. Tab capture opens the browser workflow. [Mac releases](https://github.com/rocketshiphq/recorder-ai/releases) |
| **Chrome or Edge on Mac or Windows** | Open your deployment’s `/record` page. The browser asks which surface to share each time. Local recording works without signing in. |
| **Chrome or Edge toolbar** | Install the unpacked extension from your configured deployment. Start on the tab you want to capture, choose tab audio or microphone, then pause, resume or stop from the toolbar. On Windows you can assign global shortcuts while the browser is running. [Extension setup](browser-extension/README.md) |
| **Windows desktop deployment** | The Recorder AI shortcut opens the web recorder in its own window. The companion also supports local window capture, computer audio, optional microphone input and drawing. Build the Windows package for x64 or ARM64. The packaging guide covers a portable test build and a signed MSIX with an App Installer update feed. [Windows packaging](desktop-windows/PACKAGING.md) |

For calendar-based meeting capture and participant notes, see the companion app. [Notetaker AI](https://github.com/rocketshiphq/notetaker-ai)

## Cost and privacy

| What you use | Where the data goes and what you pay for |
| --- | --- |
| **Local clips** | The Mac app saves recordings on your Mac. The browser saves them in that browser’s site data and lets you download an MP4. Recorder AI charges no license fee, and local capture needs no cloud recording or transcription account. Download clips you want to keep before clearing browser site data. |
| **Hosted browser recorder** | A static HTTPS host serves the recorder. Keeping the clip local uses storage on the person’s computer. Your hosting provider’s plan applies to serving the site. [Vercel pricing](https://vercel.com/pricing) |
| **Online library and playback** | Your Firebase project handles Google sign-in, library records and video storage. Storage, database operations and data transferred during playback can affect your bill. A 100 MB clip downloaded in full ten times transfers about 1 GB even though you store one copy. [Firebase pricing](https://firebase.google.com/pricing) |

## Get started

### Record your first clip in the browser

1. Click **Deploy to Vercel** above and sign in. Use the repository root and keep the build defaults. The initial local-recording deployment needs no environment variables.
2. Open `/record` on your new site in desktop Chrome or Edge. Choose your microphone and camera settings. Click **Start recording**, pick a tab or window, and grant the requested permissions.
3. Record a few seconds, then click **Stop**. In **Local recordings**, download the MP4 and open it to check the picture and sound.

To share a clip, configure Firebase Authentication, Firestore and Cloud Storage in your own project, apply the supplied rules and redeploy. Sign in, upload a test recording and open its link in a signed-out browser window. The guide covers Firebase Hosting, Vercel and linking to the recorder from Lovable. [Enable accounts and sharing](docs/web-deployment.md#enable-accounts-and-sharing)

### Build the Mac app from source

Use macOS 15 or later and Xcode 26 or later.

```sh
git clone https://github.com/rocketshiphq/recorder-ai.git
cd recorder-ai
REEL_PRODUCT=recorder ./scripts/build-app.sh
open "dist/Recorder AI.app"
```

Run `swift test` from the repository root. [Mac entry point](Sources/RecorderAI/main.swift) · [Web client](web/) · [Windows companion](desktop-windows/)

## Updates and source

Download new Mac installers from the product releases page. Mac builds with a configured update feed also offer **Check for Updates**. For a self-hosted web app, bring upstream changes into your deployment branch and redeploy with your existing configuration. To update the unpacked extension, replace its folder with the newly generated copy and choose **Reload** in the browser’s extensions page. [Mac releases](https://github.com/rocketshiphq/recorder-ai/releases) · [Extension updates](browser-extension/README.md#install-from-a-reel-deployment)

Recorder AI and Notetaker AI share a Swift package, browser components and services. This repository includes the dependencies for building Recorder AI on its own. Its desktop and web snapshot is based on upstream revision `128af5742c13ed8e18b3ddd48a93b051c08153c0`.

## Documentation and license

- [Self-hosting guide](docs/self-hosting.md) for running the recording library on your own infrastructure.
- [Organization configuration](docs/organization-configuration.md) for domains, OAuth clients, storage and generated access rules.
- [Public signup](docs/public-signup.md) for deployments that allow individual Google accounts.
- [Report an issue](https://github.com/rocketshiphq/recorder-ai/issues) for bugs and feature requests.
- [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
