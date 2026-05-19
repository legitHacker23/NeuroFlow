// NeuroFlow content script (YouTube)
// Reads the YouTube video's OWN caption/transcript track and ships the
// text to the background worker. No microphone, no audio capture.

(function () {
  "use strict";

  // No page console logging. Relay to the background worker, which
  // forwards to the FastAPI sink. Fire-and-forget; never throws.
  const DEBUG = true;
  const log = (...a) => {
    if (!DEBUG) return;
    try {
      chrome.runtime.sendMessage(
        { type: "LOG", source: "content-page", event: "LOG", data: { args: a } },
        () => void chrome.runtime.lastError
      );
    } catch (e) {
      /* extension context gone — ignore */
    }
  };

  let active = false;
  let lastSentVideoId = null;

  // ---- Main-world extractor -------------------------------------------
  // ytInitialPlayerResponse lives on the PAGE's window, which content
  // scripts can't read (isolated world). inject.js runs in the page
  // world and posts the caption track list back to us via postMessage.

  function injectExtractor() {
    const s = document.createElement("script");
    s.src = chrome.runtime.getURL("inject.js");
    s.onload = () => s.remove();
    (document.head || document.documentElement).appendChild(s);
  }

  function requestCaptions() {
    // Ask the already-injected extractor to re-emit for the current video.
    window.postMessage({ source: "neuroflow-host", type: "REQUEST" }, "*");
  }

  // ---- Helpers ---------------------------------------------------------

  function getThumbnail() {
    const og = document.querySelector('meta[property="og:image"]');
    return og && og.content ? og.content : null;
  }

  function pickTrack(tracks) {
    if (!tracks || !tracks.length) return null;
    const lang = (navigator.language || "en").slice(0, 2);
    // Prefer human-authored in the UI language, then any in that
    // language, then any human track, then whatever exists (incl. ASR).
    return (
      tracks.find((t) => t.lang === lang && t.kind !== "asr") ||
      tracks.find((t) => t.lang === lang) ||
      tracks.find((t) => t.kind !== "asr") ||
      tracks[0]
    );
  }

  async function fetchTranscript(baseUrl) {
    const url =
      baseUrl + (baseUrl.includes("?") ? "&" : "?") + "fmt=json3";
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) throw new Error("timedtext HTTP " + res.status);
    const data = await res.json();
    const parts = [];
    for (const ev of data.events || []) {
      if (!ev.segs) continue;
      for (const seg of ev.segs) {
        if (seg.utf8) parts.push(seg.utf8);
      }
    }
    return parts.join("").replace(/[ \t]+\n/g, "\n").trim();
  }

  async function handleCaptions(info) {
    if (!active) {
      log("captions seen but session inactive — skipping", info.videoId);
      return;
    }
    if (!info.videoId || info.videoId === lastSentVideoId) return;

    const track = pickTrack(info.tracks);
    if (!track || !track.baseUrl) {
      log("no usable caption track for", info.videoId);
      return;
    }

    try {
      const transcript = await fetchTranscript(track.baseUrl);
      if (!transcript) {
        log("empty transcript for", info.videoId);
        return;
      }
      lastSentVideoId = info.videoId;

      const payload = {
        type: "TRANSCRIPT_CHUNK",
        transcript,
        videoId: info.videoId,
        url: location.href,
        title: info.title || document.title,
        timestamp: Date.now(),
        thumbnail: getThumbnail(),
      };

      log("CAPTURED YouTube transcript →", {
        videoId: payload.videoId,
        title: payload.title,
        chars: transcript.length,
        preview: transcript.slice(0, 140) + (transcript.length > 140 ? "…" : ""),
      });

      chrome.runtime.sendMessage(payload, function (resp) {
        if (chrome.runtime.lastError) {
          log("send failed:", chrome.runtime.lastError.message);
        } else {
          log("background ack:", resp);
        }
      });
    } catch (e) {
      log("transcript fetch failed:", String(e));
    }
  }

  // ---- Page → content bridge ------------------------------------------

  window.addEventListener("message", function (ev) {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== "neuroflow" || d.type !== "YT_CAPTIONS") return;
    handleCaptions(d.payload || {});
  });

  // ---- Session gating --------------------------------------------------

  function syncSession() {
    try {
      chrome.storage.local.get(["is_active"], function (data) {
        if (chrome.runtime.lastError) return;
        const wasActive = active;
        active = !!(data && data.is_active);
        if (active && !wasActive) {
          log("session active → YouTube transcript capture ENABLED");
          lastSentVideoId = null; // re-capture the current video
          requestCaptions();
        } else if (!active && wasActive) {
          log("session ended → capture DISABLED");
          lastSentVideoId = null;
        }
      });
    } catch (e) {
      /* extension context gone */
    }
  }

  chrome.storage.onChanged.addListener(function (changes, area) {
    if (area === "local" && changes.is_active) syncSession();
  });

  // Inject the page-world extractor once, then read session state.
  injectExtractor();
  syncSession();
})();
