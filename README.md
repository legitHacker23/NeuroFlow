# NeuroFlow

NeuroFlow is a focus-guardian system for browser sessions. A Chrome
extension watches what you actually consume while you browse, a FastAPI
backend turns that into rolling behavioural context, and a pair of
Jac-orchestrated LLM agents decide — in real time — whether you've
slipped into a distraction/doomscroll loop and what to do about it.

It is built around a simple idea: *don't track clicks, track
consumption and behaviour*, summarise it cheaply, and let an LLM make
the judgment call instead of brittle if/else rules.

---

## What it does

1. **Capture (Chrome extension).** While a session is active, the
   extension records, per browser "segment" (one tab/page focus):
   - the YouTube video's own caption transcript (no microphone),
   - an rrweb behaviour recording (segment start/stop only — counts,
     not stored replay),
   - the **visible** on-screen text (viewport-only, deduped,
     CSS/nav/boilerplate filtered),
   - tab-switch / URL / window-focus activity.
2. **Ship.** Every event is POSTed to the backend `POST /log`. The
   extension itself logs nothing to the console.
3. **Store & summarise (FastAPI + SQLite).** All events are persisted
   to SQLite. On `SEGMENT ENDED`, the backend builds a compact
   *extractive summary* of the segment (site type, keywords, key
   excerpts, behaviour signal) and a rolling **15-minute context**
   (productive / distracting / neutral time, top hosts, recent
   segments).
4. **Decide (Jac LLM agents).** The backend builds an agent packet and
   runs two real LLM stages, orchestrated in Jac:
   - **Context Agent** → behaviour analysis
     (`dominantPattern`, `riskLevel`, `evidence`).
   - **Decision Agent** → a structured command for the extension.
5. **Respond.** The decision JSON is returned synchronously in the
   `/log` HTTP response and stored as an `AGENT DECISION` row.

The extension will *later* execute those commands (restrict a tab,
show an unlock task). Decision-making and enforcement are deliberately
separated — the agents never block anything themselves.

---

## Architecture

```
Chrome extension
  └─ POST /log ─────────────►  FastAPI (neuroflow-backend/server.py)
                                 ├─ SQLite (all events, WAL, batched)
                                 ├─ recent 15-min context (from SQLite)
                                 ├─ extractive per-segment summary
                                 └─ on SEGMENT ENDED:
                                      build agent packet
                                        │
                                        ▼
                               Jac workflow (neuroflow_agents.jac)
                                 ├─ Context Agent   (by llm())
                                 └─ Decision Agent  (by llm())
                                        │
                                        ▼
                               decision JSON  ──►  HTTP response
                                                   + AGENT DECISION row
```

No WebSockets, no separate agent server, no Redis. The Jac workflow is
invoked in-process via the `jac` CLI; SQLite is the only datastore.

---

## Project layout

```
neuroflow-extension/      Chrome MV3 extension
  manifest.json
  background.js           service worker: event routing, segments,
                          rrweb + visible-content orchestration,
                          ships everything to the backend
  content.js              YouTube caption-transcript reader
  inject.js               page-world extractor (caption track URLs)
  popup.html/.js/styles   session UI
  vendor/rrweb.min.js     vendored rrweb (no CDN)

neuroflow-backend/        FastAPI + Jac agents
  server.py               /log /health /stats, SQLite, summariser,
                          recent-context, agent orchestration
  neuroflow_agents.jac    Context Agent → Decision Agent (byllm)
  jac_runner.py           Python → Jac bridge (real Jac only)
  llm_client.py           LLM helper + .env loader
  .env.example            copy to .env, add your key
  neuroflow_logs.db       SQLite store (gitignored)

neuroflow-app/            Separate Jac scaffold (not part of the
                          pipeline)
.venv/                    Python environment
```

---

## Requirements

- Python environment in `.venv` (FastAPI, uvicorn, jaclang 0.15.2,
  byllm, litellm — already installed).
- A Chromium browser (load the unpacked extension).
- An LLM backend (pick one — see below).

---

## Setup

### 1. Backend

```bash
cd neuroflow-backend
../.venv/bin/python server.py        # serves on http://localhost:8080
```

Leave it running — every event and agent decision prints here, and the
SQLite file is created automatically.

### 2. LLM backend (choose one)

The model is one line in `neuroflow_agents.jac`:
`glob llm = Model("<provider/model>");`

- **Local (free, offline, unlimited).** Requires Ollama running and a
  model pulled:
  ```bash
  ollama serve &              # background service
  ollama pull gemma2:2b       # or a larger model for better quality
  ```
  Model string: `Model("ollama/gemma2:2b")`.
  *Trade-off: small local models give weaker decisions; a 7–9B model
  reasons noticeably better at the cost of speed/RAM.*

- **Gemini (higher quality, free tier is rate-limited).**
  `cp .env.example .env` and set `GEMINI_API_KEY=...`. Model string:
  `Model("gemini/gemini-2.5-flash")`. Free tier is a small number of
  requests/day — fine for demos, not continuous use.

### 3. Extension

`chrome://extensions` → Developer mode → **Load unpacked** →
select `neuroflow-extension/`. Click the icon → **Start Session**.
Browse, switch tabs; segment-end events drive the agent pipeline.

---

## The decision contract

The extension acts on the Decision Agent's JSON. One of two shapes:

```jsonc
// not distracted
{ "status": "ok", "tabId": 123, "action": "none", "reason": "..." }

// distracted
{
  "status": "distracted",
  "tabId": 123,
  "action": "restrict",
  "targetHost": "youtube.com",
  "reason": "...",
  "unlockTask": {
    "description": "Spend 5 focused minutes on Google Docs.",
    "allowedHosts": ["docs.google.com", "leetcode.com"],
    "requiredDurationSeconds": 300
  },
  "message": "..."
}
```

---

## Status & limitations (honest)

- **Decision quality depends entirely on the chosen model.** Small
  local models (e.g. `gemma2:2b`) frequently misclassify and pick
  poor unlock tasks. Gemini produces sound decisions. Pick accordingly.
- **No enforcement yet.** The extension does not actually restrict
  tabs, show overlays, or touch the calendar — decisions are returned
  and logged only. Enforcement is intentionally future work.
- **Latency.** Each `SEGMENT ENDED` runs two LLM calls synchronously
  (the request waits). Seconds-scale; gating low-value segments is
  recommended before heavy use.
- **Failure is loud, not faked.** If the LLM/Jac step fails, that
  request returns HTTP 500 and no decision is stored — the system
  never fabricates a decision or falls back to rules.
- **Privacy.** Visible page text and YouTube transcripts are sent to
  the backend and stored in local SQLite. With the Gemini backend,
  summarised context is also sent to Google. The local/Ollama backend
  keeps everything on-device.
- `neuroflow-app/` is an unrelated Jac scaffold, not used by the
  pipeline.
```
