# Recorder AI

Record your screen, a window, a region, or your camera. Save the video on your Mac and share it by link when your Reel deployment is configured.

[Download for Mac](https://github.com/rocketshiphq/recorder-ai/releases/latest) · [Self-hosting guide](https://github.com/rocketshiphq/reel-open/blob/v1.2.30/docs/self-hosting.md) · [Open-source code](https://github.com/rocketshiphq/reel-open)

## Install and use

Download [the Mac installer](https://github.com/rocketshiphq/recorder-ai/releases/latest), open the disk image, and drag **Reel Recorder** to Applications. It supports Apple silicon and Intel Macs running macOS 15 or later.

Open Reel Recorder from Applications, then choose what to capture from its menu bar icon. Local recording works without an account. For the browser recorder or share links, follow the self-hosting guide.

## Build from source

The Mac build needs Xcode 26 or later.

```sh
git clone https://github.com/rocketshiphq/reel-open.git
cd reel-open
git checkout 0911b95cc0ff69753efe23dd344ffab2fc598ad5
./scripts/build-app.sh
```

[Source for the current installer](https://github.com/rocketshiphq/reel-open/tree/0911b95cc0ff69753efe23dd344ffab2fc598ad5)

## Updates and feedback

Use **Watch → Custom → Releases** on this repo to follow Recorder AI updates. Report product bugs or request features in [Issues](https://github.com/rocketshiphq/recorder-ai/issues). Send code contributions to the [shared Reel source repo](https://github.com/rocketshiphq/reel-open) so both apps benefit from fixes.

Looking for [Notetaker AI](https://github.com/rocketshiphq/notetaker-ai)?

The Reel source is available under the [MIT License](https://github.com/rocketshiphq/reel-open/blob/main/LICENSE).
