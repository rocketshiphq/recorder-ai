# Recorder AI

Record a screen, window, browser tab or camera and save or share the video.

[Download for Mac](https://github.com/rocketshiphq/recorder-ai/releases/latest) · [Mac entry point](Sources/RecorderAI/main.swift) · [Windows companion](desktop-windows/) · [Browser app](web/)

## Build for Mac

Use macOS 15 or later and Xcode 26 or later.

```sh
git clone https://github.com/rocketshiphq/recorder-ai.git
cd recorder-ai
REEL_PRODUCT=recorder ./scripts/build-app.sh
open "dist/Recorder AI.app"
```

Run `swift test` from the repository root. See [self-hosting](docs/self-hosting.md) to configure online features with your own services.

## Source and releases

This repository publishes the desktop and web source for Recorder AI. The two apps share a Swift package, browser components and service code, so these directories appear in both product repositories. This source snapshot is based on upstream revision `128af5742c13ed8e18b3ddd48a93b051c08153c0` with deployment configuration and test data prepared for public use. The [release notes](https://github.com/rocketshiphq/recorder-ai/releases) identify the version of each Mac installer.

Report issues or submit source changes here. The companion product is available in [its own repository](https://github.com/rocketshiphq/notetaker-ai).

## License

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled components.
