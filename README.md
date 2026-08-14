# PinDown

A Chrome extension that puts a download button on every video on a Pinterest page — in the feed, in search results, and on pin pages. One click saves the video.

- **Name:** PinDown (`pinterest-video-downloader`)
- **Version:** 1.0.0
- **Manifest:** V3

## Install

Chrome 137 and later ignore the `--load-extension` command-line flag, so load it through the UI:

1. Open `chrome://extensions`
2. Turn on **Developer mode** (top right)
3. Click **Load unpacked** and select this folder
4. Browse to Pinterest — buttons appear over each video

Chrome keys unpacked extensions by folder path, so keep this folder where it is. Moving or renaming it makes Chrome treat it as a new extension.

After changing any file, hit **Reload** on the extension card.

## Usage

Hover a video and click **↓ Download**. The button reports what happened:

| Label | Meaning |
|---|---|
| `↓ Download` | Ready |
| `Finding…` | Locating the video file for this pin |
| `Downloading…` / `42%` | In progress (percentage shown when segments are being stitched) |
| `✓ Saved` | Done |
| `✓ Saved (no audio)` | Video saved, but this pin's audio is a separate stream — see Limitations |
| `✓ Saved (.ts)` | Saved as MPEG-TS, not MP4 — see Limitations |
| `Not found` | No downloadable media could be resolved for that video |
| `Failed` | The download itself errored — check the console for `[pvd]` |

Files are named by the video's media hash, e.g. `pinterest-e74ebeeb04055daf79841a5f816a592e.mp4`, so the same video always lands on the same filename and repeat downloads are easy to spot.

## How it works

Pinterest plays video through Media Source Extensions, so a `<video>` element's `src` is always a `blob:` URL — useless to a downloader. The real files live on `pinimg.com`, keyed by a 32-character hash shared across every rendition of one video:

```
i.pinimg.com/videos/thumbnails/originals/e7/4e/be/<hash>.0000000.jpg   poster
v1.pinimg.com/videos/iht/hls/e7/4e/be/<hash>.m3u8                      HLS
v1.pinimg.com/videos/iht/expMp4/e7/4e/be/<hash>_720w.mp4               MP4
```

Each button reads the hash from its own video's poster and resolves only URLs carrying that hash. This is what stops every button on a page from downloading whichever video happened to appear first in the HTML.

Resolution order, per video:

1. A direct `http` URL on the element, if there is one
2. The hash, matched against Pinterest's inline JSON payloads
3. A fetch of that specific pin page (grid tiles never carry their media URLs)
4. The hash alone, which pins down the CDN path — the directory segment varies (`iht`, `mc`, …), so each is probed

A progressive MP4 is always preferred. When none exists, the HLS segments are downloaded and concatenated.

### The buttons live outside Pinterest's DOM

All buttons sit in a single `#pvd-layer` attached to `<html>`, positioned over each video with `position: fixed`.

This is deliberate. Pinterest wraps videos in elements that use `transform`, and a transform creates a stacking context that traps any `z-index` set inside it — so a button placed next to the video loses to the player controls and to the hover overlay no matter how large its `z-index` is. At the root it competes with those overlays instead of underneath them.

It also means hovering a button doesn't bubble into Pinterest's pin element, so their Save overlay never opens on top of it. That's what makes one-click work straight from the feed without opening the pin first.

## Limitations

**Separate audio tracks.** Some pins ship HLS with audio as its own stream and no progressive MP4. Muxing two fMP4 tracks needs a real muxer, which isn't practical in a content script, so the video saves without sound and the button says `✓ Saved (no audio)` rather than handing back a silent file that looks fine. Most pins have a progressive MP4 and are unaffected.

**Legacy MPEG-TS pins.** Older videos are served as MPEG-TS segments. Concatenated they form a valid stream but not an MP4 container, so they're saved as `.ts` — playable in VLC and most players, but not renamed to `.mp4`, which would produce a file many players reject.

## Files

| File | Role |
|---|---|
| `manifest.json` | MV3 manifest, permissions, icons |
| `content.js` | Button layer, media resolution, HLS stitching |
| `background.js` | Service worker; performs downloads, validates host and filename |
| `styles.css` | Button and overlay-layer styling |
| `icon/` | 16 / 32 / 48 / 128 px icons |

## Permissions

| Permission | Why |
|---|---|
| `downloads` | To save the video file |
| `https://*.pinterest.com/*` | To add buttons and look up pin data |
| `https://*.pinimg.com/*` | To fetch the video files and playlists |

The service worker refuses any download whose URL is not on `pinimg.com`, and sanitizes filenames before writing.

## Notes

This is an unpacked developer extension, not a Web Store listing. If you ever publish it, check the Chrome Web Store branding policy first — extension names that lead with another company's trademark can imply affiliation.
