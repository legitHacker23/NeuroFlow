// NeuroFlow background service worker
// Bridges content scripts to the Jac backend and owns session state.

const API_BASE = "http://localhost:8080";

// Flip to false to silence logging. Logs appear in the SERVICE WORKER
// console (chrome://extensions → NeuroFlow → "service worker" link),
// which is a DIFFERENT console from the page and the popup.
const DEBUG = true;

// ---- Log transport ------------------------------------------------------
// The extension no longer console.logs anything. Every event is POSTed to
// the FastAPI sink, which prints it server-side. Fire-and-forget: never
// awaits, never throws, never console.logs (including on failure — that
// would recurse). If DEBUG is false, nothing is sent.

function sendLog(source, event, data) {
  if (!DEBUG) return;
  try {
    fetch(API_BASE + "/log", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source,
        event,
        data,
        ts: new Date().toISOString(),
      }),
      keepalive: true, // still flush if the SW is suspending
    }).catch(() => {});
  } catch (e) {
    /* logging must never break the extension */
  }
}

// Ad-hoc variadic logger (mirrors the old console.log call sites).
const log = (...a) => sendLog("bg", "LOG", { args: a });

// ---- Structured log helpers ---------------------------------------------
// Same event shapes as before; they now ship to the backend instead of
// the service-worker console. `at` is injected first for scannability.

function logNeuroFlowEvent(eventType, data) {
  sendLog(
    "bg",
    eventType,
    Object.assign({ at: new Date().toISOString() }, data)
  );
}

function logSessionState(eventType, sessionActive, extra) {
  sendLog(
    "bg",
    eventType,
    Object.assign(
      { at: new Date().toISOString(), sessionActive },
      extra || {}
    )
  );
}

// ---- Session state ------------------------------------------------------

function defaultState() {
  return {
    is_active: false,
    start_time: null,
    chunks_sent: 0,
  };
}

async function getState() {
  const data = await chrome.storage.local.get([
    "is_active",
    "start_time",
    "chunks_sent",
  ]);
  return Object.assign(defaultState(), data);
}

async function setState(patch) {
  await chrome.storage.local.set(patch);
}

// ---- Backend calls ------------------------------------------------------

async function postJSON(path, body) {
  const res = await fetch(API_BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  // Some endpoints may return empty bodies.
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

async function ingestChunk(chunk) {
  const state = await getState();
  if (!state.is_active) {
    log("chunk DROPPED (no active session):", chunk.transcript);
    return; // Drop chunks outside a session.
  }

  const body = {
    transcript: chunk.transcript,
    videoId: chunk.videoId || null,
    url: chunk.url,
    title: chunk.title,
    timestamp: chunk.timestamp,
    thumbnail: chunk.thumbnail || null,
  };

  log("RECEIVED chunk → POST /ingest", body);

  try {
    const resp = await postJSON("/ingest", body);
    const next = (state.chunks_sent || 0) + 1;
    await setState({ chunks_sent: next });
    log(`POST /ingest OK — chunks_sent now ${next}`, resp);
  } catch (e) {
    log("POST /ingest FAILED:", String(e), "(is the backend running?)");
    throw e;
  }
}

async function startSession() {
  await setState({
    is_active: true,
    start_time: Date.now(),
    chunks_sent: 0,
  });
  logSessionState("SESSION STARTED", true);
  // Begin recording the currently active tab.
  enqueueSegment(() => startSegment());
}

async function endSession() {
  const state = await getState();
  try {
    await postJSON("/end_session", {
      start_time: state.start_time,
      end_time: Date.now(),
      chunks_sent: state.chunks_sent,
    });
  } finally {
    await setState({ is_active: false });
    logSessionState("SESSION ENDED", false, {
      chunks_sent: state.chunks_sent,
    });
    // Close out the in-flight segment.
    enqueueSegment(() => stopSegment("session_ended"));
  }
}

// ---- Message routing ----------------------------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  switch (message.type) {
    case "TRANSCRIPT_CHUNK":
      ingestChunk(message)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true; // async response

    case "SESSION_START":
      startSession()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;

    case "SESSION_END":
      endSession()
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;

    case "VISIBLE_CONTENT": {
      const url =
        (message && message.url) || (sender && sender.url) || null;
      const sample = message && message.sample;
      if (!sample) return; // malformed — ignore

      if (!activeSegment) {
        logContentEvent("SAMPLE SKIPPED", {
          reason: "no_active_segment",
          url,
        });
        return;
      }

      const samples = activeSegment.contentSamples;
      const last = samples[samples.length - 1];
      if (last && last.text === sample.text) return; // dup (full text)

      samples.push({
        at: sample.at,
        trigger: sample.trigger,
        charCount: sample.charCount,
        text: sample.text,
      });

      logContentEvent("SAMPLE ADDED", {
        segmentId: activeSegment.segmentId,
        trigger: sample.trigger,
        charCount: sample.charCount,
        contentSampleCount: samples.length,
      });
      return;
    }

    case "LOG":
      // Content-script logs are relayed here, then to the backend, so
      // the page never console.logs either.
      sendLog(
        (message && message.source) || "content-page",
        (message && message.event) || "LOG",
        (message && message.data) || {}
      );
      return;

    default:
      return;
  }
});

// ---- Tab activity logging (debug) -----------------------------------
// Logs the active tab's metadata on tab switch / window-focus / link
// navigation, but ONLY while a session is running. Logs nothing when no
// session is active. Observability only — sends nothing anywhere.

async function logTabActivity(reason, tabId) {
  try {
    const state = await getState();
    if (!state.is_active) return; // only record during an active session

    let tab = null;
    if (tabId != null) {
      tab = await chrome.tabs.get(tabId).catch(() => null);
    } else {
      const [activeTab] = await chrome.tabs.query({
        active: true,
        lastFocusedWindow: true,
      });
      tab = activeTab || null;
    }
    const eventType =
      {
        switched: "TAB SWITCHED",
        "window-focus": "WINDOW FOCUS",
        navigated: "URL UPDATED",
      }[reason] || "TAB ACTIVITY";

    logNeuroFlowEvent(eventType, {
      reason,
      tabId: tab && tab.id,
      windowId: tab && tab.windowId,
      url: tab && tab.url,
      title: tab && tab.title,
      audible: tab && tab.audible,
      chunks_sent: state.chunks_sent,
    });
  } catch (e) {
    log("tab activity log failed:", String(e));
  }
}

// ---- rrweb segment recording ----------------------------------------
// Records the active tab with rrweb while a session is running. Segments
// rotate on tab switch / url change / session end. Nothing is stored or
// sent — only START / END / SKIPPED summaries are logged. All state here
// is in-memory and temporary by design.

function logRRWebEvent(eventType, data) {
  sendLog("rrweb", eventType, data);
}

// Content-capture logs ship to the backend under the "content" source.
function logContentEvent(eventType, data) {
  sendLog("content", eventType, data);
}

let activeSegment = null; // { segmentId, tabId, windowId, url, title, startedAt }

// Serialize all segment transitions so rapid tab switches can't interleave
// a stop with the wrong tab.
let segChain = Promise.resolve();
function enqueueSegment(task) {
  segChain = segChain
    .then(task)
    .catch((e) => log("segment task error:", String(e)));
  return segChain;
}

function isRestrictedUrl(url) {
  if (!url) return true;
  return (
    /^(chrome|edge|brave|about|chrome-extension|moz-extension|devtools|view-source|file):/i.test(
      url
    ) ||
    /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(
      url
    )
  );
}

async function resolveTab(tabId) {
  try {
    if (tabId != null) return await chrome.tabs.get(tabId);
    const [t] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true,
    });
    return t || null;
  } catch (e) {
    return null;
  }
}

// --- injected into the page's isolated world (no outer scope refs) ---

function nfStartRecorder() {
  try {
    if (window.__nfRRWeb && typeof window.__nfRRWeb.stop === "function") {
      try {
        window.__nfRRWeb.stop();
      } catch (e) {}
    }
    var rec = window.rrweb && window.rrweb.record;
    if (!rec) return { ok: false, error: "rrweb_unavailable" };
    var state = { count: 0, stop: null };
    state.stop = rec({
      emit: function () {
        state.count++;
      },
    });
    window.__nfRRWeb = state;
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

function nfStopRecorder() {
  try {
    var s = window.__nfRRWeb;
    if (!s) return { eventCount: 0, found: false };
    if (typeof s.stop === "function") {
      try {
        s.stop();
      } catch (e) {}
    }
    var c = s.count || 0;
    try {
      delete window.__nfRRWeb;
    } catch (e) {
      window.__nfRRWeb = null;
    }
    return { eventCount: c, found: true };
  } catch (e) {
    return { eventCount: 0, found: false };
  }
}

// ---- Visible content capture (page side) ----------------------------
// Injected into the active tab alongside (but independent of) rrweb.
// Logs the text actually visible in the viewport on scroll / mutation /
// segment start. Debounced + dedup'd. Logs only — stores nothing.

function nfStartCapture(segmentId, initialTrigger) {
  try {
    if (window.__nfContent && typeof window.__nfContent.stop === "function") {
      try {
        window.__nfContent.stop();
      } catch (e) {}
    }

    var SELECTOR = "h1,h2,h3,p,li,a,span,div,yt-formatted-string";
    var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1 };

    function isVisible(el) {
      var r = el.getBoundingClientRect();
      if (!r || r.width <= 0 || r.height <= 0) return false;
      var vw = window.innerWidth || document.documentElement.clientWidth;
      var vh = window.innerHeight || document.documentElement.clientHeight;
      return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
    }

    function collectVisibleText() {
      var nodes = document.querySelectorAll(SELECTOR);
      var seen = Object.create(null);
      var parts = [];
      for (var i = 0; i < nodes.length; i++) {
        var el = nodes[i];
        if (SKIP_TAGS[el.tagName]) continue;
        // Never read anything inside a password field.
        if (el.closest && el.closest('input[type="password"]')) continue;
        if (!isVisible(el)) continue;
        var t = (el.innerText || el.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (!t) continue;
        if (seen[t]) continue; // collapse parent/child duplication
        seen[t] = 1;
        parts.push(t);
      }
      return parts.join(" | ");
    }

    var DEBOUNCE_MS = 500;
    var timer = null;
    var pendingTrigger = initialTrigger || "initial_load";

    function doCapture() {
      timer = null;
      var trigger = pendingTrigger;
      var text = collectVisibleText();
      var url = location.href;

      if (!text) return; // nothing visible — nothing to sample
      // Page-side dedup cuts message traffic; the background also dedups
      // against the last stored sample (authoritative).
      if (window.__nfContent && window.__nfContent.lastText === text) return;
      if (window.__nfContent) window.__nfContent.lastText = text;

      try {
        chrome.runtime.sendMessage({
          type: "VISIBLE_CONTENT",
          url: url,
          sample: {
            at: new Date().toISOString(),
            trigger: trigger,
            charCount: text.length,
            text: text,
          },
        });
      } catch (e) {
        // Extension context invalidated (reload) — the capturer is torn
        // down shortly; safe to ignore.
      }
    }

    function schedule(trigger) {
      pendingTrigger = trigger;
      if (timer) clearTimeout(timer);
      timer = setTimeout(doCapture, DEBOUNCE_MS);
    }

    var onScroll = function () {
      schedule("scroll");
    };
    window.addEventListener("scroll", onScroll, {
      passive: true,
      capture: true,
    });

    var mo = new MutationObserver(function () {
      schedule("mutation");
    });
    mo.observe(document.documentElement || document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    window.__nfContent = {
      segmentId: segmentId,
      lastText: null,
      stop: function () {
        try {
          if (timer) clearTimeout(timer);
        } catch (e) {}
        try {
          window.removeEventListener("scroll", onScroll, { capture: true });
        } catch (e) {}
        try {
          mo.disconnect();
        } catch (e) {}
        try {
          delete window.__nfContent;
        } catch (e) {
          window.__nfContent = null;
        }
      },
    };

    // Initial capture for this segment (debounced so the page settles).
    schedule(pendingTrigger);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

function nfStopCapture() {
  try {
    if (
      window.__nfContent &&
      typeof window.__nfContent.stop === "function"
    ) {
      window.__nfContent.stop();
      return { ok: true };
    }
    return { ok: false, found: false };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function startSegment(tabId, captureTrigger = "initial_load") {
  const state = await getState();
  if (!state.is_active) return; // only while a session runs

  const tab = await resolveTab(tabId);
  if (!tab || tab.id == null) return;

  if (isRestrictedUrl(tab.url)) {
    activeSegment = null;
    logRRWebEvent("SEGMENT SKIPPED", {
      reason: "restricted_url",
      url: tab.url || null,
    });
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["vendor/rrweb.min.js"],
    });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: nfStartRecorder,
    });
    if (!res || !res.result || !res.result.ok) {
      activeSegment = null;
      logRRWebEvent("SEGMENT SKIPPED", {
        reason: "restricted_url",
        url: tab.url || null,
      });
      return;
    }
  } catch (e) {
    // Injection blocked: protected page, no host access, or tab gone.
    activeSegment = null;
    logRRWebEvent("SEGMENT SKIPPED", {
      reason: "restricted_url",
      url: tab.url || null,
    });
    return;
  }

  activeSegment = {
    segmentId:
      (crypto.randomUUID && crypto.randomUUID()) || "seg_" + Date.now(),
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || null,
    title: tab.title || null,
    startedAt: new Date().toISOString(),
    eventCount: 0,
    contentSamples: [],
  };

  logRRWebEvent("SEGMENT STARTED", {
    segmentId: activeSegment.segmentId,
    tabId: activeSegment.tabId,
    windowId: activeSegment.windowId,
    url: activeSegment.url,
    title: activeSegment.title,
    startedAt: activeSegment.startedAt,
  });

  // Start visible-content capture for this segment. Best-effort: a
  // failure here must never tear down the rrweb segment.
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: nfStartCapture,
      args: [activeSegment.segmentId, captureTrigger],
    });
  } catch (e) {
    log("content capture inject failed:", String(e));
  }
}

// ---- Deterministic extractive segment summary (no LLM) --------------
// Collapses the redundant per-capture viewport dumps into one compact,
// bounded object: site/behaviour signal + extractive key excerpts +
// keywords. Pure function; reads seg, mutates nothing.

const NF_STOPWORDS = new Set(
  ("the a an and or but if then else of to in on at by for with from as is " +
    "are was were be been being this that these those it its it's i you he " +
    "she we they them his her our your their not no yes do does did has have " +
    "had can will just so up out about into over after more most your what " +
    "when where which who how why all any like get got one two new now see " +
    "use using used also via per vs etc")
    .split(" ")
);

function nfNormalize(s) {
  return (s || "").replace(/\s+/g, " ").trim();
}

function nfSiteType(url, title) {
  const u = (url || "").toLowerCase();
  const t = (title || "").toLowerCase();
  if (/youtube\.com\/shorts|\/reel|tiktok\.com/.test(u)) return "short_feed";
  if (/youtube\.com\/watch|vimeo\.com|twitch\.tv/.test(u)) return "video";
  if (
    /(^|\.)x\.com|twitter\.com|reddit\.com|instagram\.com|facebook\.com/.test(
      u
    )
  )
    return "social_feed";
  if (/github\.com|gitlab\.com|stackoverflow\.com|localhost:\d/.test(u))
    return "code";
  if (
    /docs\.google\.|notion\.so|overleaf\.com|mail\.google|outlook\.|\/compose/.test(
      u
    )
  )
    return "doc_or_compose";
  if (/\/wiki\/|medium\.com|substack\.com|\.edu\/|arxiv\.org/.test(u))
    return "article";
  if (/news|blog|article/.test(u) || /\| .*news/.test(t)) return "article";
  return "other";
}

function nfCapWords(s, max) {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const sp = cut.lastIndexOf(" ");
  return (sp > max * 0.6 ? cut.slice(0, sp) : cut).trim() + "…";
}

// ---- keyExcerpt quality filters -------------------------------------

const NF_NAV_WORDS =
  /\b(about|careers|contact|help|browse|explore|overview|resources|rules|updates|discussions|participants|portfolio|privacy|terms|cookies?|sitemap|newsletter|sign ?in|sign ?up|log ?in|log ?out|signup|login|register|settings|profile|account|subscribe|follow|share|bookmark|menu|sitemap|home|search|host a hackathon|join a hackathon|my projects|project gallery|create project|edit project|download the app)\b/gi;

function cleanExcerpt(s) {
  return nfNormalize(String(s || ""))
    .replace(/^[\s|>•·*\-–—:]+/, "")
    .replace(/[\s|>•·*]+$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// True when an excerpt is CSS/code/nav/footer/UI rather than content.
function isJunkExcerpt(s) {
  const t = s || "";
  const len = t.length;
  if (len < 60) return true; // very short
  if (len > 600) return true; // overly long raw blob

  // CSS / code signatures — must never reach keyExcerpts.
  const braces = (t.match(/[{}]/g) || []).length;
  const semis = (t.match(/;/g) || []).length;
  if (braces >= 1 && (semis >= 1 || /[a-z-]+\s*:\s*[^;]+;/i.test(t)))
    return true;
  if (semis >= 2 && /[a-z-]{2,}\s*:\s*[^;]+;/i.test(t)) return true;
  if (
    /rgba?\(|hsla?\(|#[0-9a-fA-F]{3,6}\b|\b\d+(px|rem|em|vh|vw)\b|!important|@media|::?[a-z-]+\s*\{|\.[A-Za-z_][\w-]*\s*\{/.test(
      t
    )
  )
    return true;
  if (
    /=>|function\s*\(|\b(var|const|let)\s|<\/?[a-z][\w-]*>|\/\*|\*\/|\{\{|\}\}/.test(
      t
    )
  )
    return true;

  const words = t.split(/\s+/).filter(Boolean);
  const wc = words.length;
  const sentencey = /[.!?]["')\]]?(\s|$)/.test(t);
  const capWords = words.filter((w) => /^[A-Z(]/.test(w)).length;
  const capRatio = wc ? capWords / wc : 0;
  const navHits = (t.match(NF_NAV_WORDS) || []).length;

  // Menu / footer / sidebar salad: no real sentence, but Title-Case
  // heavy or several nav/account tokens.
  if (!sentencey && wc >= 5 && (capRatio >= 0.5 || navHits >= 2))
    return true;
  if (navHits >= 3) return true;

  // Mostly non-letters (icons, counters, separators) or too few words.
  const letters = (t.match(/[a-zA-Z]/g) || []).length;
  if (letters / len < 0.55) return true;
  if (wc < 8) return true;

  return false;
}

function scoreExcerpt(s, tf, title) {
  const toks = s.toLowerCase().match(/[a-z][a-z'-]{2,}/g) || [];
  if (!toks.length) return 0;

  let tfScore = 0;
  for (const w of toks) if (!NF_STOPWORDS.has(w)) tfScore += tf.get(w) || 0;
  tfScore /= Math.sqrt(toks.length);

  let score = tfScore;

  // Overlap with the page title = strong "main content" signal.
  const titleTerms = new Set(
    (title || "").toLowerCase().match(/[a-z][a-z'-]{2,}/g) || []
  );
  let overlap = 0;
  for (const w of new Set(toks)) if (titleTerms.has(w)) overlap++;
  score += overlap * 2;

  // Prose bonuses: real sentences in the preferred length window.
  if (/[.!?]/.test(s)) score += 2;
  if (s.length >= 60 && s.length <= 300) score += 2;
  const lowerWords = (s.match(/\b[a-z]{3,}\b/g) || []).length;
  score += Math.min(lowerWords, 12) * 0.2;

  return score;
}

// Drop excerpts that are near-duplicates of an already-kept (higher
// scored) one — by token Jaccard similarity or containment.
function dedupeSimilarExcerpts(list) {
  const sig = (x) =>
    new Set(
      (x.toLowerCase().match(/[a-z][a-z'-]{2,}/g) || []).filter(
        (w) => !NF_STOPWORDS.has(w)
      )
    );
  const out = [];
  for (const item of list) {
    const a = sig(item.text);
    let dup = false;
    for (const kept of out) {
      const lc = item.text.toLowerCase();
      const kc = kept.text.toLowerCase();
      if (lc.includes(kc) || kc.includes(lc)) {
        dup = true;
        break;
      }
      const b = sig(kept.text);
      if (!a.size || !b.size) continue;
      let inter = 0;
      for (const w of a) if (b.has(w)) inter++;
      if (inter / (a.size + b.size - inter) >= 0.6) {
        dup = true;
        break;
      }
    }
    if (!dup) out.push(item);
  }
  return out;
}

function summarizeSegment(seg, durationSeconds) {
  const host = (() => {
    try {
      return new URL(seg.url).host;
    } catch (e) {
      return null;
    }
  })();

  const base = {
    siteType: nfSiteType(seg.url, seg.title),
    host,
    title: seg.title || null,
    url: seg.url || null,
    durationSeconds,
    captureCount: seg.contentSamples.length,
    eventCount: seg.eventCount,
  };

  if (!seg.contentSamples.length) {
    return Object.assign(base, {
      note: "no_content",
      triggerBreakdown: {},
      keywords: [],
      keyExcerpts: [],
    });
  }

  // 1. Explode captures → fragments; track frequency + reading order.
  const freq = new Map(); // fragment -> { count, order }
  const triggerBreakdown = {};
  let totalCharsSeen = 0;
  let order = 0;

  for (const s of seg.contentSamples) {
    triggerBreakdown[s.trigger] = (triggerBreakdown[s.trigger] || 0) + 1;
    totalCharsSeen += s.charCount || 0;
    for (const raw of String(s.text || "").split(" | ")) {
      const f = nfNormalize(raw);
      if (!f) continue;
      const e = freq.get(f);
      if (e) e.count++;
      else freq.set(f, { count: 1, order: order++ });
    }
  }

  const n = seg.contentSamples.length;
  const NAV = new Set([
    "subscribe",
    "sign in",
    "log in",
    "home",
    "menu",
    "search",
    "skip to content",
    "share",
    "save",
    "more",
    "settings",
  ]);

  // 2. Keep content-bearing fragments; drop chrome/boilerplate.
  const kept = [];
  for (const [f, { count, order: ord }] of freq) {
    const lower = f.toLowerCase();
    if (NAV.has(lower)) continue;
    const letters = (f.match(/[a-zA-Z]/g) || []).length;
    if (letters / f.length < 0.5) continue; // mostly digits/punctuation
    const titleish = base.title && base.title.includes(f);
    if (f.length < 24 && !titleish) continue; // short → likely nav/labels
    // Short + ubiquitous across captures = sticky chrome (header/footer).
    if (f.length < 60 && n >= 5 && count / n >= 0.6 && !titleish) continue;
    kept.push({ f, count, ord });
  }

  // 3. Build clean excerpt candidates: clean → drop junk (CSS / nav /
  //    footer / UI) BEFORE dedup, so a junk container blob can't absorb
  //    the good paragraphs. Over-long container blobs are sentence-split
  //    so real prose inside them is salvaged instead of discarded.
  const rawBlockCount = kept.length;
  const candidates = [];
  for (const k of kept.slice(0, 400)) {
    const text = cleanExcerpt(k.f);
    if (text.length <= 600) {
      if (!isJunkExcerpt(text)) candidates.push({ text, ord: k.ord });
      continue;
    }
    for (const piece of text.split(/(?<=[.!?])\s+/)) {
      const s = cleanExcerpt(piece);
      if (s.length >= 60 && s.length <= 300 && !isJunkExcerpt(s)) {
        candidates.push({ text: s, ord: k.ord });
      }
    }
  }

  // 3b. Containment near-dedup on the CLEAN candidates (longest first).
  candidates.sort((a, b) => b.text.length - a.text.length);
  const accepted = [];
  for (const c of candidates) {
    const lc = c.text.toLowerCase();
    if (accepted.some((a) => a.lc.includes(lc))) continue;
    accepted.push({ ...c, lc });
  }

  // 4. Term frequencies (title terms weighted) for scoring + keywords.
  const tf = new Map();
  const addTerms = (text, weight) => {
    const toks = text.toLowerCase().match(/[a-z][a-z'-]{2,}/g) || [];
    for (const w of toks) {
      if (NF_STOPWORDS.has(w)) continue;
      tf.set(w, (tf.get(w) || 0) + weight);
    }
  };
  if (base.title) addTerms(base.title, 3);
  for (const a of accepted) addTerms(a.text, 1);

  const keywords = [...tf.entries()]
    .filter(([, v]) => v > 1)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([w]) => w);

  // 5. Score → near-dedup → keep the best 3–6 in reading order.
  const ranked = accepted
    .map((a) => ({
      text: a.text,
      ord: a.ord,
      score: scoreExcerpt(a.text, tf, base.title),
    }))
    .sort((x, y) => y.score - x.score);
  const deduped = dedupeSimilarExcerpts(ranked);
  const keyExcerpts = deduped
    .slice(0, 6)
    .sort((x, y) => x.ord - y.ord)
    .map((x) => nfCapWords(x.text, 300));

  logContentEvent("SUMMARY FILTER", {
    segmentId: seg.segmentId,
    rawBlocks: rawBlockCount,
    candidates: candidates.length,
    accepted: accepted.length,
    afterDedupe: deduped.length,
    keyExcerptsKept: keyExcerpts.length,
  });

  const firstSample = nfNormalize(
    String(seg.contentSamples[0].text || "").split(" | ")[0]
  );
  const lastSample = nfNormalize(
    String(seg.contentSamples[n - 1].text || "").split(" | ")[0]
  );

  return Object.assign(base, {
    triggerBreakdown,
    totalCharsSeen,
    distinctBlocksKept: accepted.length,
    keywords,
    keyExcerpts,
    firstSeen: nfCapWords(firstSample, 120),
    lastSeen: nfCapWords(lastSample, 120),
  });
}

async function stopSegment(endedBecause) {
  const seg = activeSegment;
  if (!seg) return;
  activeSegment = null;

  let eventCount = 0;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: seg.tabId },
      func: nfStopRecorder,
    });
    if (res && res.result) eventCount = res.result.eventCount || 0;
  } catch (e) {
    // Tab closed/navigated before we could read the count — report 0.
  }
  seg.eventCount = eventCount;

  // Tear down visible-content capture (listeners + observer).
  try {
    await chrome.scripting.executeScript({
      target: { tabId: seg.tabId },
      func: nfStopCapture,
    });
  } catch (e) {
    // Tab gone — its listeners died with it anyway.
  }

  const endedAt = new Date().toISOString();
  const durationSeconds =
    Math.round(
      ((Date.parse(endedAt) - Date.parse(seg.startedAt)) / 1000) * 100
    ) / 100;

  logRRWebEvent("SEGMENT ENDED", {
    segmentId: seg.segmentId,
    tabId: seg.tabId,
    windowId: seg.windowId,
    url: seg.url,
    title: seg.title,
    startedAt: seg.startedAt,
    endedAt,
    durationSeconds,
    eventCount,
    endedBecause,
    contentSampleCount: seg.contentSamples.length,
    summary: summarizeSegment(seg, durationSeconds),
  });
}

// Stop the current segment (if any) and start a fresh one for `tabId`.
function rotateSegment(endedBecause, tabId) {
  enqueueSegment(async () => {
    const state = await getState();
    if (!state.is_active) return; // only while a session runs
    await stopSegment(endedBecause);
    // Map the rotation cause to the content-capture trigger vocabulary.
    const trigger =
      endedBecause === "url_updated" ? "url_updated" : "tab_active";
    await startSegment(tabId, trigger);
  });
}

// Fires when you click/switch to a different tab.
chrome.tabs.onActivated.addListener((info) => {
  logTabActivity("switched", info.tabId);
  rotateSegment("tab_switched", info.tabId);
});

// Fires when you switch Chrome windows (also a "tab change" to the user).
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return; // focus left Chrome
  logTabActivity("window-focus");
  // The active tab changes with the window; no window_focus enum value,
  // so this rotates as the closest match: tab_switched.
  rotateSegment("tab_switched");
});

// Fires when the active tab navigates to a new link/URL. Deduped so a
// single navigation (url change + "complete") logs once.
const lastNavUrl = {};

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab.active) return; // only what the user is actually viewing
  const url =
    changeInfo.url ||
    (changeInfo.status === "complete" ? tab.url : null);
  if (!url) return;
  if (lastNavUrl[tabId] === url) return; // collapse the url+complete pair
  lastNavUrl[tabId] = url;
  logTabActivity("navigated", tabId);
  rotateSegment("url_updated", tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  delete lastNavUrl[tabId];
});

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getState();
  // Never resume a stale session across an extension reload.
  if (state.is_active) await setState({ is_active: false });
});
