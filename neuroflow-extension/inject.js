// NeuroFlow page-world extractor (YouTube only)
// Runs in the PAGE's main world so it can read window.ytInitialPlayerResponse,
// which holds the video's caption track URLs. Posts the track list back to
// the content script. Does NOT capture audio or anything else.

(function () {
  "use strict";

  function extract() {
    try {
      var pr = window.ytInitialPlayerResponse;
      if (!pr) return null;
      var tl =
        pr.captions && pr.captions.playerCaptionsTracklistRenderer;
      var tracks = (tl && tl.captionTracks) || [];
      var vd = pr.videoDetails || {};
      return {
        videoId: vd.videoId || null,
        title: vd.title || null,
        tracks: tracks.map(function (t) {
          return {
            baseUrl: t.baseUrl,
            lang: t.languageCode,
            kind: t.kind || null,
          };
        }),
      };
    } catch (e) {
      return null;
    }
  }

  function emit() {
    var data = extract();
    if (data && data.videoId) {
      window.postMessage(
        { source: "neuroflow", type: "YT_CAPTIONS", payload: data },
        "*"
      );
    }
  }

  // YouTube is a single-page app — re-emit when the video changes.
  window.addEventListener("yt-navigate-finish", function () {
    setTimeout(emit, 800);
  });
  window.addEventListener("yt-page-data-updated", function () {
    setTimeout(emit, 400);
  });

  // Explicit re-emit request from the content script (e.g. session start).
  window.addEventListener("message", function (ev) {
    if (
      ev.source === window &&
      ev.data &&
      ev.data.source === "neuroflow-host" &&
      ev.data.type === "REQUEST"
    ) {
      emit();
    }
  });

  // Initial reads (the SPA may hydrate the player response slightly late).
  emit();
  setTimeout(emit, 1500);
})();
