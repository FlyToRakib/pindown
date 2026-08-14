(() => {
  const BUTTON_CLASS = "pvd-download-button";
  const LAYER_ID = "pvd-layer";

  let layer = null;

  /*
   * Pinterest plays video through MSE, so a <video> element
   * almost always has a blob: currentSrc. The real files live
   * on pinimg.com and are keyed by a 32-hex media hash that is
   * shared by the poster image, the HLS playlist and the
   * progressive MP4:
   *
   *   i.pinimg.com/videos/thumbnails/originals/e7/4e/be/<hash>.0000000.jpg
   *   v1.pinimg.com/videos/iht/hls/e7/4e/be/<hash>.m3u8
   *   v1.pinimg.com/videos/iht/expMp4/e7/4e/be/<hash>_720w.mp4
   *
   * That hash is what lets us give each video on the page its
   * own URL instead of handing every button the first match in
   * the document.
   */

  const HASH_RE = /([0-9a-f]{32})/i;
  // Only a /videos/thumbnails/ poster carries the media hash. A pin's
  // still image (i.pinimg.com/736x/...) has its own unrelated hash, and
  // treating that as media would resolve to nothing.
  const VIDEO_THUMB_RE = /\/videos\/thumbnails\/[^"']*?([0-9a-f]{32})/i;
  const MEDIA_HOST = "https://v1.pinimg.com/videos";
  const RENDITIONS = [1080, 720, 640, 540, 480, 360, 240];
  // Pinterest spreads video across a few CDN directories and the
  // right one is not derivable from the hash, so try each.
  const MEDIA_DIRS = ["iht", "mc", "oc", "otf"];
  const MEDIA_URL_RE =
    /https?:\\?\/\\?\/[^\s"'<>)\]]+?\.(?:mp4|m3u8)(?:\?[^\s"'<>)\]]*)?/gi;
  // Grid links come as /pin/<id>/ but SEO links as /pin/<slug>--<id>/.
  const PIN_ID_RE = /\/pin\/(?:[^/?#]*?--)?(\d{6,})/;

  // video element -> button element (iterated on every reposition,
  // so this cannot be a WeakMap)
  const live = new Map();
  // media hash -> { mp4, hls }
  const mediaByHash = new Map();
  // pin id -> Promise<{ mp4, hls } | null>
  const pinLookups = new Map();

  let scriptScanLength = 0;

  // ---------------------------------------------------------
  // URL helpers
  // ---------------------------------------------------------

  function cleanUrl(url) {
    return url
      .replace(/\\u002f/gi, "/")
      .replace(/\\\//g, "/")
      .replace(/&amp;/gi, "&")
      .replace(/^["']|["']$/g, "")
      .replace(/[\\",'\]})]+$/, "");
  }

  function hashOf(url) {
    const match = url && url.match(HASH_RE);

    return match ? match[1].toLowerCase() : null;
  }

  function remember(url) {
    const hash = hashOf(url);

    if (!hash) {
      return;
    }

    const entry = mediaByHash.get(hash) || {};

    if (url.includes(".mp4")) {
      // Prefer the widest rendition we have seen.
      if (!entry.mp4 || widthOf(url) > widthOf(entry.mp4)) {
        entry.mp4 = url;
      }
    } else if (url.includes(".m3u8")) {
      // The master playlist has no _NNNw suffix; keep that one.
      if (!entry.hls || !/_\d+w\.m3u8/.test(url)) {
        entry.hls = url;
      }
    }

    mediaByHash.set(hash, entry);
  }

  function widthOf(url) {
    const match = url.match(/_(\d+)w\.mp4/);

    return match ? Number(match[1]) : 0;
  }

  /*
   * Every HLS rendition has a progressive twin under expMp4,
   * so an .m3u8 is never a dead end.
   *   .../hls/e7/4e/be/<hash>.m3u8 -> .../expMp4/e7/4e/be/<hash>_720w.mp4
   */
  function mp4FromHls(hlsUrl) {
    if (!hlsUrl || !hlsUrl.includes("/hls/")) {
      return null;
    }

    const base = hlsUrl.split("?")[0];
    const match = base.match(/\/hls\/(.+?)\/([0-9a-f]{32})(?:_(\d+)w)?\.m3u8$/i);

    if (!match) {
      return null;
    }

    const [, dirs, hash, width] = match;

    return base
      .replace(/\/hls\/.*$/, `/expMp4/${dirs}/${hash}_${width || 720}w.mp4`);
  }

  async function urlExists(url) {
    try {
      const response = await fetch(url, { method: "HEAD" });

      return response.ok;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------
  // Finding the media for one specific <video>
  // ---------------------------------------------------------

  function directUrl(video) {
    const candidates = [
      video.currentSrc,
      video.getAttribute("src"),
      video.getAttribute("data-src"),
      video.getAttribute("data-video-src")
    ];

    const source = video.querySelector("source");

    if (source) {
      candidates.push(source.getAttribute("src"), source.src);
    }

    for (const candidate of candidates) {
      // blob:/ mediasource: URLs are useless to a downloader.
      if (!candidate || !/^https?:/i.test(candidate)) {
        continue;
      }

      if (/\.(mp4|m3u8)/i.test(candidate)) {
        return cleanUrl(candidate);
      }
    }

    return null;
  }

  /*
   * The media hash is what makes a grid button download its own
   * video. Every rendition of one video shares it:
   *   thumbnails/originals/ce/bd/2a/<hash>.0000000.jpg
   *   iht/hls/ce/bd/2a/<hash>.m3u8
   *   iht/expMp4/ce/bd/2a/<hash>_720w.mp4
   */
  function videoHash(video) {
    const fromPoster = (video.getAttribute("poster") || "")
      .match(VIDEO_THUMB_RE);

    if (fromPoster) {
      return fromPoster[1].toLowerCase();
    }

    const scope = video.closest("[data-test-id], [data-grid-item]") ||
      video.parentElement;

    for (const img of scope?.querySelectorAll("img") || []) {
      const match = (img.currentSrc || img.src || "").match(VIDEO_THUMB_RE);

      if (match) {
        return match[1].toLowerCase();
      }
    }

    return null;
  }

  async function hlsFromHash(hash) {
    const dirs = `${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash.slice(4, 6)}`;

    for (const segment of MEDIA_DIRS) {
      const url = `${MEDIA_HOST}/${segment}/hls/${dirs}/${hash}.m3u8`;

      if (await urlExists(url)) {
        return url;
      }
    }

    return null;
  }

  /*
   * A grid item links to its own pin, which is the only correct
   * source for that tile. location.pathname is the *page's* pin,
   * so it may only stand in for a video that has no media hash
   * of its own -- otherwise every tile on a pin page resolves to
   * the pin being viewed.
   */
  function pinIdFor(video, allowLocation) {
    const link = video.closest("a[href*='/pin/']") ||
      video.closest("[data-test-id], [data-grid-item]")
        ?.querySelector("a[href*='/pin/']");

    const fromLink = link?.getAttribute("href")?.match(PIN_ID_RE);

    if (fromLink) {
      return fromLink[1];
    }

    if (!allowLocation) {
      return null;
    }

    const fromLocation = location.pathname.match(PIN_ID_RE);

    return fromLocation ? fromLocation[1] : null;
  }

  /*
   * Read the inline JSON payloads Pinterest ships (Relay
   * hydration, __PWS_DATA__, ld+json) rather than serialising
   * the whole DOM, which costs megabytes on a scrolled feed.
   */
  function scanScripts(force) {
    const scripts = document.querySelectorAll("script");

    if (!force && scripts.length === scriptScanLength) {
      return;
    }

    scriptScanLength = scripts.length;

    for (const script of scripts) {
      const text = script.textContent;

      if (!text || text.length < 32 || !text.includes("pinimg.com")) {
        continue;
      }

      for (const match of text.matchAll(MEDIA_URL_RE)) {
        remember(cleanUrl(match[0]));
      }
    }
  }

  function fetchPin(pinId) {
    if (pinLookups.has(pinId)) {
      return pinLookups.get(pinId);
    }

    const lookup = (async () => {
      try {
        const response = await fetch(`/pin/${pinId}/`, {
          credentials: "include"
        });

        if (!response.ok) {
          return null;
        }

        const html = await response.text();
        const found = { mp4: null, hls: null };

        /*
         * The ld+json video snippet is the most reliable field,
         * but VideoObject also carries a caption MediaObject
         * with its own contentUrl, so pin the match to a real
         * media extension instead of taking the first one.
         */
        const snippet = html.match(
          /"@type":"VideoObject"[\s\S]*?"contentUrl":"(https[^"]*?\.(?:mp4|m3u8)[^"]*)"/
        );

        if (snippet) {
          const url = cleanUrl(snippet[1]);

          remember(url);

          if (url.includes(".mp4")) {
            found.mp4 = url;
          }
        }

        for (const match of html.matchAll(MEDIA_URL_RE)) {
          const url = cleanUrl(match[0]);

          remember(url);

          if (url.includes(".mp4")) {
            found.mp4 = found.mp4 || url;
          } else if (!found.hls) {
            found.hls = url;
          }
        }

        return found.mp4 || found.hls ? found : null;
      } catch (error) {
        console.warn("[pvd] pin lookup failed", pinId, error);

        return null;
      }
    })();

    pinLookups.set(pinId, lookup);

    return lookup;
  }

  /*
   * Pinterest ships a progressive MP4 for most videos but not
   * all, and the available rendition differs per video, so walk
   * the widths the master playlist actually advertises.
   */
  async function mp4ForHls(hlsUrl) {
    const direct = mp4FromHls(hlsUrl);

    if (direct && await urlExists(direct)) {
      return direct;
    }

    let widths = RENDITIONS;

    try {
      const response = await fetch(hlsUrl);

      if (response.ok) {
        const text = await response.text();
        const advertised = [...text.matchAll(/_(\d+)w\.m3u8/g)]
          .map((match) => Number(match[1]));

        if (advertised.length) {
          widths = [...new Set(advertised)].sort((a, b) => b - a);
        }
      }
    } catch {
      // Fall through to the default rendition list.
    }

    for (const width of widths) {
      const candidate = hlsUrl
        .split("?")[0]
        .replace("/hls/", "/expMp4/")
        .replace(/(?:_\d+w)?\.m3u8$/, `_${width}w.mp4`);

      if (await urlExists(candidate)) {
        return candidate;
      }
    }

    return null;
  }

  async function resolveMedia(video) {
    const hash = videoHash(video);
    const found = { mp4: null, hls: null, hash };

    // A URL that belongs to a different video is worse than no
    // URL at all -- that is what made every tile download the
    // pin being viewed.
    const matches = (url) => !hash || !url || hashOf(url) === hash;

    const direct = directUrl(video);

    if (direct && matches(direct)) {
      if (direct.includes(".mp4")) {
        return { ...found, mp4: direct };
      }

      found.hls = direct;
    }

    if (hash) {
      scanScripts();

      const entry = mediaByHash.get(hash);

      if (entry?.mp4) {
        return { ...found, mp4: entry.mp4, hls: entry.hls || found.hls };
      }

      found.hls = found.hls || entry?.hls || null;
    }

    // Ask Pinterest for this exact pin. Grid tiles never carry
    // their media URLs in the page we can already see.
    const pinId = pinIdFor(video, !hash);

    if (pinId) {
      const fromPin = await fetchPin(pinId);

      if (fromPin) {
        if (hash) {
          const entry = mediaByHash.get(hash);

          if (entry?.mp4) {
            return { ...found, mp4: entry.mp4, hls: entry.hls || found.hls };
          }
        }

        if (fromPin.mp4 && matches(fromPin.mp4)) {
          return { ...found, mp4: fromPin.mp4, hls: fromPin.hls || found.hls };
        }

        if (matches(fromPin.hls)) {
          found.hls = found.hls || fromPin.hls;
        }
      }
    }

    // Last resort, and the one that carries grid tiles: the hash
    // alone pins down the CDN path.
    if (!found.hls && hash) {
      found.hls = await hlsFromHash(hash);
    }

    if (found.hls) {
      found.mp4 = await mp4ForHls(found.hls);
    }

    return found.mp4 || found.hls ? found : null;
  }

  // ---------------------------------------------------------
  // HLS fallback: stitch the segments into a playable MP4
  // ---------------------------------------------------------

  function parseByteRange(value, previousEnd) {
    const [lengthPart, offsetPart] = value.split("@");
    const length = Number(lengthPart);
    const offset = offsetPart === undefined
      ? previousEnd
      : Number(offsetPart);

    return { offset, end: offset + length - 1, nextEnd: offset + length };
  }

  function parsePlaylist(text, baseUrl) {
    const lines = text.split(/\r?\n/);
    const parts = [];

    let pendingRange = null;
    let previousEnd = 0;

    for (const line of lines) {
      const trimmed = line.trim();

      if (!trimmed) {
        continue;
      }

      if (trimmed.startsWith("#EXT-X-MAP:")) {
        const uri = trimmed.match(/URI="([^"]+)"/)?.[1];
        const range = trimmed.match(/BYTERANGE="([^"]+)"/)?.[1];

        if (uri) {
          parts.push({
            url: new URL(uri, baseUrl).href,
            range: range ? parseByteRange(range, 0) : null
          });
        }

        continue;
      }

      if (trimmed.startsWith("#EXT-X-BYTERANGE:")) {
        pendingRange = parseByteRange(trimmed.slice(17), previousEnd);
        previousEnd = pendingRange.nextEnd;

        continue;
      }

      if (trimmed.startsWith("#")) {
        continue;
      }

      parts.push({
        url: new URL(trimmed, baseUrl).href,
        range: pendingRange
      });

      pendingRange = null;
    }

    return parts;
  }

  function pickVariant(text, baseUrl) {
    const lines = text.split(/\r?\n/);

    let best = null;
    let bestBandwidth = -1;

    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) {
        continue;
      }

      const bandwidth = Number(
        lines[i].match(/BANDWIDTH=(\d+)/)?.[1] || 0
      );
      const uri = lines[i + 1]?.trim();

      if (uri && !uri.startsWith("#") && bandwidth > bestBandwidth) {
        bestBandwidth = bandwidth;
        best = new URL(uri, baseUrl).href;
      }
    }

    return best;
  }

  async function fetchHlsBlob(playlistUrl, onProgress) {
    const master = await fetch(playlistUrl);

    if (!master.ok) {
      throw new Error(`playlist ${master.status}`);
    }

    const masterText = await master.text();
    let variantUrl = playlistUrl;
    let variantText = masterText;

    /*
     * When the master declares an audio group the video variants
     * are video-only, and stitching them yields a silent file.
     * Muxing two fMP4 tracks is out of reach here, so report it
     * rather than hand back a mute video that looks fine.
     */
    const separateAudio = /#EXT-X-MEDIA:TYPE=AUDIO/.test(masterText);

    if (masterText.includes("#EXT-X-STREAM-INF:")) {
      variantUrl = pickVariant(masterText, playlistUrl);

      if (!variantUrl) {
        throw new Error("no variant");
      }

      const variant = await fetch(variantUrl);

      if (!variant.ok) {
        throw new Error(`variant ${variant.status}`);
      }

      variantText = await variant.text();
    }

    const parts = parsePlaylist(variantText, variantUrl);

    if (!parts.length) {
      throw new Error("no segments");
    }

    const buffers = [];

    for (let i = 0; i < parts.length; i++) {
      const { url, range } = parts[i];
      const init = range
        ? { headers: { Range: `bytes=${range.offset}-${range.end}` } }
        : undefined;

      const response = await fetch(url, init);

      if (!response.ok) {
        throw new Error(`segment ${response.status}`);
      }

      buffers.push(await response.arrayBuffer());
      onProgress(Math.round(((i + 1) / parts.length) * 100));
    }

    /*
     * Newer pins ship fragmented MP4 segments, which concatenate
     * straight into a playable .mp4. Older ones ship MPEG-TS,
     * which concatenates into a valid stream but NOT an MP4
     * container -- calling that .mp4 produces a file most
     * players reject, so label it for what it is.
     */
    const fragmented = /#EXT-X-MAP:/.test(variantText) ||
      parts.some(({ url }) => /\.(cmf[va]|m4s|mp4)(\?|$)/i.test(url));

    return {
      blob: new Blob(buffers, {
        type: fragmented ? "video/mp4" : "video/mp2t"
      }),
      separateAudio,
      extension: fragmented ? "mp4" : "ts"
    };
  }

  // ---------------------------------------------------------
  // Downloading
  // ---------------------------------------------------------

  function safeName(name) {
    return name.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120);
  }

  function sendDownload(url, filename) {
    return new Promise((resolve) => {
      // The port dies when the extension is reloaded or updated
      // while the page stays open.
      if (!chrome.runtime?.id) {
        resolve({ ok: false, error: "Extension reloaded — refresh the page" });

        return;
      }

      try {
        chrome.runtime.sendMessage(
          { action: "download", url, filename },
          (response) => {
            if (chrome.runtime.lastError) {
              resolve({ ok: false, error: chrome.runtime.lastError.message });

              return;
            }

            resolve(response || { ok: false, error: "No response" });
          }
        );
      } catch (error) {
        resolve({ ok: false, error: error.message });
      }
    });
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = filename;
    link.style.display = "none";

    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ---------------------------------------------------------
  // Button
  // ---------------------------------------------------------

  function setLabel(button, text, state) {
    button.textContent = text;
    button.dataset.pvdState = state || "";
  }

  function resetLater(button, delay) {
    clearTimeout(button.pvdResetTimer);

    button.pvdResetTimer = setTimeout(() => {
      button.disabled = false;
      setLabel(button, "↓ Download");
    }, delay);
  }

  async function handleClick(video, button) {
    button.disabled = true;
    setLabel(button, "Finding…", "busy");

    let media = null;

    try {
      media = await resolveMedia(video);
    } catch (error) {
      console.warn("[pvd] resolve failed", error);
    }

    if (!media) {
      setLabel(button, "Not found", "error");
      resetLater(button, 2500);

      return;
    }

    // Name by media hash first: it is unique per video, whereas
    // one pin id can cover several videos.
    const hash = media.hash || hashOf(media.mp4 || media.hls || "");
    const pinId = pinIdFor(video, !media.hash);
    const stem = safeName(`pinterest-${hash || pinId || Date.now()}`);

    if (media.mp4) {
      setLabel(button, "Downloading…", "busy");

      const result = await sendDownload(media.mp4, `${stem}.mp4`);

      if (result.ok) {
        setLabel(button, "✓ Saved", "done");
      } else {
        console.warn("[pvd] download failed", result.error);
        setLabel(button, "Failed", "error");
      }

      resetLater(button, 2500);

      return;
    }

    // HLS only: pull every segment and stitch them together.
    setLabel(button, "0%", "busy");

    try {
      const { blob, separateAudio, extension } = await fetchHlsBlob(
        media.hls,
        (percent) => setLabel(button, `${percent}%`, "busy")
      );

      saveBlob(blob, `${stem}.${extension}`);

      const caveat = separateAudio
        ? " (no audio)"
        : extension === "ts" ? " (.ts)" : "";

      setLabel(button, `✓ Saved${caveat}`, "done");
    } catch (error) {
      console.warn("[pvd] hls download failed", error);
      setLabel(button, "Failed", "error");
    }

    resetLater(button, 2500);
  }

  /*
   * Pinterest's grid navigates on pointerdown/mousedown, not
   * click, so swallowing click alone still opens the pin.
   */
  function swallow(event) {
    event.preventDefault();
    event.stopPropagation();
  }

  function isUsableVideo(video) {
    const rect = video.getBoundingClientRect();

    return rect.width >= 80 && rect.height >= 80;
  }

  /*
   * Every button lives in one layer attached to <html>, not
   * beside its video.
   *
   * Pinterest wraps videos in ancestors that use `transform`,
   * and a transform creates a stacking context that traps any
   * z-index set inside it -- so a button placed next to the
   * video loses to the player controls and to the hover overlay
   * no matter how large its z-index is. Sitting at the root, the
   * layer competes with those overlays instead of underneath
   * them.
   *
   * Living outside the pin's subtree also means hovering a
   * button no longer bubbles into Pinterest's pin element, so
   * their Save overlay never opens over it.
   */
  function getLayer() {
    if (layer?.isConnected) {
      return layer;
    }

    layer = document.createElement("div");
    layer.id = LAYER_ID;
    document.documentElement.appendChild(layer);

    return layer;
  }

  const INSET = 10;

  function place(button, video) {
    const rect = video.getBoundingClientRect();

    if (rect.width < 80 || rect.height < 80) {
      button.style.display = "none";

      return;
    }

    /*
     * Anchor to the part of the video actually on screen. A
     * half-scrolled tile in a feed still has a visible corner,
     * and pinning to rect.top alone would push the button above
     * the viewport where it cannot be seen or clicked.
     */
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth);
    const bottom = Math.min(rect.bottom, window.innerHeight);

    if (right - left < 70 || bottom - top < 44) {
      button.style.display = "none";

      return;
    }

    button.style.display = "";

    // Top-left: Pinterest's Save button owns the top-right
    // corner and the player controls own the bottom edge.
    const width = button.offsetWidth || 100;
    const height = button.offsetHeight || 31;

    button.style.left =
      `${Math.round(Math.min(left + INSET, right - width - 2))}px`;
    button.style.top =
      `${Math.round(Math.min(top + INSET, bottom - height - 2))}px`;
  }

  function sync() {
    for (const [video, button] of live) {
      if (!video.isConnected || !button.isConnected) {
        button.remove();
        live.delete(video);

        continue;
      }

      place(button, video);
    }
  }

  function attach(video) {
    const existing = live.get(video);

    if (existing?.isConnected) {
      place(existing, video);

      return;
    }

    if (!isUsableVideo(video)) {
      return;
    }

    const button = document.createElement("button");

    button.className = BUTTON_CLASS;
    button.type = "button";
    button.title = "Download this video";
    setLabel(button, "↓ Download");

    for (const type of ["pointerdown", "mousedown", "touchstart", "auxclick"]) {
      button.addEventListener(type, swallow, true);
    }

    button.addEventListener("click", (event) => {
      swallow(event);

      if (!button.disabled) {
        handleClick(video, button);
      }
    }, true);

    getLayer().appendChild(button);
    live.set(video, button);
    place(button, video);
  }

  function scan() {
    for (const video of document.querySelectorAll("video")) {
      try {
        attach(video);
      } catch (error) {
        console.warn("[pvd] attach failed", error);
      }
    }

    sync();
  }

  // ---------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------

  let scheduled = false;
  let ignoreMutations = false;
  let syncQueued = false;

  /*
   * Buttons are positioned from viewport coordinates, so they
   * have to follow every scroll frame. Repositioning is cheap;
   * rescanning for new videos is not, so they are separate.
   */
  function requestSync() {
    if (syncQueued) {
      return;
    }

    syncQueued = true;

    requestAnimationFrame(() => {
      syncQueued = false;
      sync();
    });
  }

  function schedule() {
    requestSync();

    if (scheduled || ignoreMutations) {
      return;
    }

    scheduled = true;

    setTimeout(() => {
      scheduled = false;

      // Our own appendChild would otherwise retrigger the
      // observer and spin the scan forever.
      ignoreMutations = true;

      try {
        scan();
      } finally {
        // Let the mutations we just caused flush first.
        setTimeout(() => {
          ignoreMutations = false;
        }, 0);
      }
    }, 250);
  }

  const observer = new MutationObserver(schedule);

  function start() {
    scan();

    observer.observe(document.documentElement, {
      childList: true,
      subtree: true
    });

    // Pinterest swaps a pin's media in after the element
    // already exists, so re-check on the events that matter
    // rather than polling every two seconds.
    window.addEventListener("scroll", requestSync, {
      passive: true,
      capture: true
    });
    window.addEventListener("resize", schedule, { passive: true });
    document.addEventListener("loadeddata", schedule, true);
    document.addEventListener("play", schedule, true);

    /*
     * A fullscreen element paints in the browser's top layer,
     * above everything in the normal tree, so the layer has to
     * move inside it to stay visible.
     */
    document.addEventListener("fullscreenchange", () => {
      const host = document.fullscreenElement || document.documentElement;

      if (layer && layer.parentElement !== host) {
        host.appendChild(layer);
      }

      requestSync();
    });

    // Catches layout shifts that fire no event of their own,
    // such as Pinterest's own animations settling.
    setInterval(requestSync, 500);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();
