const ALLOWED_HOSTS = /(^|\.)pinimg\.com$/i;

function sanitize(name) {
  const cleaned = (name || "")
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);

  if (!cleaned) {
    return "pinterest-video.mp4";
  }

  return /\.mp4$/i.test(cleaned) ? cleaned : `${cleaned}.mp4`;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action !== "download") {
    return false;
  }

  let host;

  try {
    host = new URL(message.url).hostname;
  } catch {
    sendResponse({ ok: false, error: "Invalid URL" });

    return false;
  }

  if (!ALLOWED_HOSTS.test(host)) {
    sendResponse({ ok: false, error: `Refusing host ${host}` });

    return false;
  }

  chrome.downloads.download(
    {
      url: message.url,
      filename: sanitize(message.filename),
      saveAs: false,
      conflictAction: "uniquify"
    },
    (downloadId) => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });

        return;
      }

      if (downloadId === undefined) {
        sendResponse({ ok: false, error: "Download did not start" });

        return;
      }

      sendResponse({ ok: true, downloadId });
    }
  );

  // Keep the message channel open for the async callback above.
  return true;
});
