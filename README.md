# AniWebScale

AniWebScale sharpens and upscales fullscreen anime videos in Chrome and Firefox
using Anime4K or Real-ESRGAN. Processing runs locally on your GPU. The website
keeps control of playback, audio and subtitles. AniWebScale collects no telemetry.

## Install from source

Use Node.js 24 or 26+ and run these commands from the repository root.

```sh
npm ci
npm run build:all
```

- **Chrome** — Open `chrome://extensions`, enable **Developer mode**, click
  **Load unpacked** and select `dist-chrome`.
- **Firefox** — Open `about:debugging#/runtime/this-firefox`, click
  **Load Temporary Add-on** and select `dist-firefox/manifest.json`.
  Firefox removes temporary add-ons when it restarts.

## Enhance a video

1. Open the AniWebScale popup on a video site and grant access to that site.
2. Choose a mode and quality level. **Output: Auto** matches the player size
   and accounts for display scaling.
3. Use the video player's fullscreen button. Enhancement starts automatically
   and stops when you exit fullscreen.

The browser renderer requires WebGPU. Optional backends include a
[Windows x64 renderer](native/README.md) for video WebGPU cannot read and a
[Linux Vulkan host](native/linux-host/README.md) for Real-ESRGAN in Firefox
and Zen. DRM-protected video may still be unavailable.

[Testing](docs/TESTING.md) · [Changelog](CHANGELOG.md) ·
[MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
