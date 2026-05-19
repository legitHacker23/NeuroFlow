// NeuroFlow popup controller — vanilla JS state machine.

(function () {
  "use strict";

  const API_BASE = "http://localhost:8000";
  const POLL_MS = 5000;

  const VIEWS = {
    idle: "view-idle",
    active: "view-active",
    alert: "view-alert",
    summary: "view-summary",
  };

  let pollTimer = null;
  let currentView = null;
  let interventionShown = false;

  const $ = (id) => document.getElementById(id);

  // ---- View switching --------------------------------------------------

  function showView(name) {
    if (currentView === name) return;
    Object.values(VIEWS).forEach((id) => {
      $(id).classList.remove("is-active");
    });
    $(VIEWS[name]).classList.add("is-active");
    currentView = name;
  }

  function setBanner(visible) {
    $("conn-banner").hidden = !visible;
  }

  // ---- Formatting helpers ---------------------------------------------

  function fmtClock(seconds) {
    seconds = Math.max(0, Math.floor(seconds));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = seconds % 60;
    const pad = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function fmtDuration(seconds) {
    seconds = Math.max(0, Math.floor(seconds));
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${seconds}s`;
  }

  function arousalColor(score) {
    if (score < 0.4) return "var(--green)";
    if (score < 0.7) return "var(--yellow)";
    return "var(--red)";
  }

  // ---- Backend ---------------------------------------------------------

  async function api(path, options) {
    const res = await fetch(API_BASE + path, options);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }

  function bg(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, (resp) => {
        void chrome.runtime.lastError;
        resolve(resp || {});
      });
    });
  }

  // ---- Local session state --------------------------------------------

  function getLocal() {
    return new Promise((resolve) => {
      chrome.storage.local.get(
        ["is_active", "start_time", "chunks_sent"],
        (d) => resolve(d || {})
      );
    });
  }

  // ---- Active session polling -----------------------------------------

  async function tick() {
    const local = await getLocal();
    const startTime = local.start_time || Date.now();

    // Local elapsed clock keeps ticking even if the backend is down.
    const elapsedSec = (Date.now() - startTime) / 1000;
    $("elapsed").textContent = fmtClock(elapsedSec);

    try {
      const status = await api("/session_status");
      setBanner(false);

      const score = clamp01(Number(status.arousal_score ?? 0));
      $("arousal-fill").style.width = Math.round(score * 100) + "%";
      $("arousal-fill").style.background = arousalColor(score);
      $("arousal-pct").textContent = Math.round(score * 100) + "%";

      const count =
        status.content_analyzed ?? local.chunks_sent ?? 0;
      $("content-count").textContent = count;

      if (status.intervention_needed && !interventionShown) {
        showIntervention(status);
      }
    } catch (e) {
      // Backend unreachable — keep the clock alive, flag the connection.
      setBanner(true);
      $("content-count").textContent = local.chunks_sent ?? 0;
    }
  }

  function clamp01(n) {
    if (Number.isNaN(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  function startPolling() {
    stopPolling();
    tick();
    pollTimer = setInterval(tick, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  // ---- Intervention ----------------------------------------------------

  function showIntervention(status) {
    interventionShown = true;
    stopPolling();

    const mins =
      status.spiral_minutes != null
        ? Math.round(status.spiral_minutes)
        : "several";
    const hours =
      status.assignment_due_hours != null
        ? status.assignment_due_hours
        : "a few";

    $("alert-msg").textContent =
      `You've been in a high-arousal browsing spiral for ${mins} minutes. ` +
      `Your assignment is due in ${hours} hours.`;

    $("restructure-pane").hidden = true;
    $("schedule-list").innerHTML = "";
    $("restructure-spinner").style.display = "flex";

    showView("alert");
  }

  async function acceptIntervention() {
    $("restructure-pane").hidden = false;
    $("restructure-spinner").style.display = "flex";
    $("schedule-list").innerHTML = "";
    $("btn-restructure").disabled = true;
    $("btn-ignore").disabled = true;

    try {
      const result = await api("/accept_intervention", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accepted: true }),
      });
      renderSchedule(result.schedule || []);
    } catch (e) {
      $("restructure-spinner").style.display = "none";
      $("schedule-list").innerHTML =
        '<p class="muted">Couldn\'t reach NeuroFlow. Try again shortly.</p>';
    } finally {
      $("btn-restructure").disabled = false;
      $("btn-ignore").disabled = false;
    }
  }

  function renderSchedule(items) {
    $("restructure-spinner").style.display = "none";
    const list = $("schedule-list");
    list.innerHTML = "";

    if (!items.length) {
      list.innerHTML =
        '<p class="muted">Your evening is protected.</p>';
      return;
    }

    items.forEach((item, i) => {
      const row = document.createElement("div");
      row.className = "sched-item";
      row.style.animationDelay = i * 0.08 + "s";

      const time = document.createElement("span");
      time.className = "sched-time";
      time.textContent = item.time || item.start || "";

      const task = document.createElement("span");
      task.className = "sched-task";
      task.textContent = item.task || item.title || item.label || "";

      row.appendChild(time);
      row.appendChild(task);
      list.appendChild(row);
    });
  }

  // ---- Summary ---------------------------------------------------------

  async function showSummary() {
    showView("summary");
    try {
      const s = await api("/session_summary");
      setBanner(false);

      $("sum-time").textContent = fmtDuration(
        s.total_seconds ?? s.duration ?? 0
      );

      const peak = s.peak_arousal || {};
      $("sum-peak").textContent =
        peak.title || peak.site || peak.url || "—";

      const z = s.zones || {};
      const low = clamp01(Number(z.low ?? 0));
      const med = clamp01(Number(z.medium ?? 0));
      const high = clamp01(Number(z.high ?? 0));
      const total = low + med + high || 1;
      $("zone-low").style.width = (low / total) * 100 + "%";
      $("zone-med").style.width = (med / total) * 100 + "%";
      $("zone-high").style.width = (high / total) * 100 + "%";

      const verdict = $("verdict");
      const vIcon = $("verdict-icon");
      const vText = $("verdict-text");

      if (s.intervention_happened) {
        if (s.intervention_accepted || s.calendar_restructured) {
          verdict.classList.remove("clean");
          vIcon.textContent = "🛡️";
          vText.textContent = "Your evening is protected";
        } else {
          verdict.classList.remove("clean");
          vIcon.textContent = "⚠️";
          vText.textContent = "Intervention offered — you chose to continue";
        }
      } else {
        verdict.classList.add("clean");
        vIcon.textContent = "✓";
        vText.textContent = "No intervention needed";
      }
    } catch (e) {
      setBanner(true);
      $("sum-time").textContent = "—";
      $("verdict-text").textContent = "Summary unavailable";
    }
  }

  // ---- Actions ---------------------------------------------------------

  async function onStart() {
    await bg({ type: "SESSION_START" });
    interventionShown = false;
    showView("active");
    startPolling();
  }

  async function onEnd() {
    stopPolling();
    await bg({ type: "SESSION_END" });
    await showSummary();
  }

  function onIgnore() {
    interventionShown = true; // don't re-prompt this session
    showView("active");
    startPolling();
  }

  async function onDone() {
    interventionShown = false;
    showView("idle");
  }

  // ---- Boot ------------------------------------------------------------

  async function boot() {
    $("btn-start").addEventListener("click", onStart);
    $("btn-end").addEventListener("click", onEnd);
    $("btn-restructure").addEventListener("click", acceptIntervention);
    $("btn-ignore").addEventListener("click", onIgnore);
    $("btn-done").addEventListener("click", onDone);

    const local = await getLocal();
    if (local.is_active) {
      showView("active");
      startPolling();
    } else {
      showView("idle");
    }
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
