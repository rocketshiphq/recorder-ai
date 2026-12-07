# Recorder AI

Record a walkthrough of one browser tab, a window, or your whole screen. Save the clip locally, or connect your own backend to share a playback link.

[Download for Mac](https://github.com/rocketshiphq/recorder-ai/releases/latest) · [Windows build instructions](desktop-windows/PACKAGING.md) · [Self-host the full app](docs/self-hosting.md)

[![Deploy the web app with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Frocketshiphq%2Frecorder-ai&project-name=recorder-ai&repository-name=recorder-ai)

Open **/record** on your deployment to make a local clip. Connect Firebase for sign-in, a shared library, and playback links. [Vercel setup and Lovable options](docs/web-deployment.md)

![Recorder AI browser recording setup with screen, microphone, and camera controls](docs/images/recorder-ai.png)

## Try your first recording

1. In desktop Chrome or Edge, open **/record** and choose your microphone and camera settings.
2. Start the recording, choose a tab, window, or screen in the browser picker, and confirm.
3. Pause and resume, then stop. Play the clip back locally. On a configured team deployment, copy its share link and open it as a viewer.

## Build for Mac

Use macOS 15 or later and Xcode 26 or later.

```sh
git clone https://github.com/rocketshiphq/recorder-ai.git
cd recorder-ai
REEL_PRODUCT=recorder ./scripts/build-app.sh
open "dist/Recorder AI.app"
```

Run `swift test` from the repository root. See the [Mac entry point](Sources/RecorderAI/main.swift), [web client](web/), [Windows companion](desktop-windows/), and [browser extension](browser-extension/).

## Source and releases

Recorder AI and its [companion app](https://github.com/rocketshiphq/notetaker-ai) share a Swift package, browser components, and services. Each repository includes those dependencies so it can be built on its own. This desktop and web snapshot is based on upstream revision `128af5742c13ed8e18b3ddd48a93b051c08153c0`. The [Mac releases](https://github.com/rocketshiphq/recorder-ai/releases) have their own version history.

[Report an issue](https://github.com/rocketshiphq/recorder-ai/issues) or submit a pull request here. The project is [MIT licensed](LICENSE). Bundled dependencies have their own [third-party notices](THIRD_PARTY_NOTICES.md).
