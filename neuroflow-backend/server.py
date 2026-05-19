"""
NeuroFlow log sink — FastAPI server that receives the extension's log
events, prints them, and persists them to SQLite.

Run:

    python3 server.py            (binds 127.0.0.1:8080)

or with reload:

    ../.venv/bin/uvicorn server:app --port 8080 --reload

Real-time write strategy (why it's built this way):
  - The /log endpoint NEVER touches the DB. It enqueues and returns
    immediately — matches the extension's fire-and-forget POSTs and
    keeps request latency ~0 even under bursts.
  - A single dedicated writer thread owns the only write connection
    (SQLite has one writer; one thread = zero lock contention) and
    commits in BATCHES. One fsync per batch instead of one per event
    is the single biggest throughput win for bursty telemetry.
  - WAL mode + synchronous=NORMAL: concurrent reads while writing,
    far fewer "database is locked" errors, ~order-of-magnitude faster
    small-write throughput than the rollback-journal default.
"""

import json
import os
import queue
import sqlite3
import sys
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware

from jac_runner import run_neuroflow_agents

# Line-buffer stdout so logs appear promptly even when the server's
# output is redirected/piped to a file (block-buffered by default).
try:
    sys.stdout.reconfigure(line_buffering=True)
except Exception:
    pass

DB_PATH = os.environ.get(
    "NEUROFLOW_DB", str(Path(__file__).parent / "neuroflow_logs.db")
)

# Tuning knobs. BATCH_MAX caps rows per transaction; FLUSH_INTERVAL caps
# how long the first queued row waits before being committed (latency
# ceiling). QUEUE_MAX bounds memory if the writer ever falls behind.
BATCH_MAX = 200
FLUSH_INTERVAL = 0.25  # seconds
QUEUE_MAX = 20000

_q: "queue.Queue" = queue.Queue(maxsize=QUEUE_MAX)
_SENTINEL = object()
_stats = {"received": 0, "written": 0, "dropped": 0}

_COLOR = {
    "bg": "\033[38;5;42m",
    "rrweb": "\033[38;5;221m",
    "content": "\033[38;5;75m",
    "backend": "\033[38;5;213m",
}
_RESET = "\033[0m"
_DIM = "\033[2m"


def _connect():
    conn = sqlite3.connect(DB_PATH)
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA synchronous=NORMAL;")
    conn.execute("PRAGMA busy_timeout=5000;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS logs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            received_at TEXT NOT NULL,
            ts          TEXT,
            source      TEXT,
            event       TEXT,
            data        TEXT
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_logs_received_at "
        "ON logs(received_at)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_logs_source_event "
        "ON logs(source, event)"
    )
    conn.commit()
    return conn


# ---- Recent SEGMENT ENDED context (read-side helper) ----------------
# Debug/helper only: rolls up the last N minutes of segment summaries
# into a compact context object. Read-only; opens its own connection
# (WAL allows concurrent reads while the writer thread commits).


def _parse_iso(s):
    if not s or not isinstance(s, str):
        return None
    try:
        v = s.strip()
        if v.endswith("Z"):
            v = v[:-1] + "+00:00"
        dt = datetime.fromisoformat(v)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _host_match(host, entry):
    host = (host or "").lower()
    if not host:
        return False
    if "." in entry:                 # full domain → exact / subdomain
        return host == entry or host.endswith("." + entry)
    return entry in host             # bare keyword → substring


_PRODUCTIVE = (
    "docs.google.com", "canvas", "devpost", "github",
    "claude.ai", "chatgpt.com",
)
_DISTRACTING = (
    "youtube.com", "reddit.com", "x.com", "twitter.com",
    "instagram.com", "tiktok.com",
)


def _classify(host, site_type):
    if (
        any(_host_match(host, e) for e in _PRODUCTIVE)
        or site_type == "doc_or_compose"
    ):
        return "productive"
    if (
        any(_host_match(host, e) for e in _DISTRACTING)
        or site_type in ("social_feed", "short_form_video")
    ):
        return "distracting"
    return "neutral"


def get_recent_segments(minutes=15):
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=minutes)

    rows = []
    try:
        conn = sqlite3.connect(DB_PATH)
        try:
            rows = conn.execute(
                "SELECT received_at, ts, data FROM logs "
                "WHERE event = 'SEGMENT ENDED' "
                "ORDER BY id DESC LIMIT 2000"
            ).fetchall()
        finally:
            conn.close()
    except Exception:
        rows = []

    segments = []
    for received_at, ts, data_json in rows:
        try:
            d = json.loads(data_json) if data_json else {}
        except Exception:
            continue
        summ = d.get("summary") or {}

        ended = (
            _parse_iso(d.get("endedAt"))
            or _parse_iso(ts)
            or _parse_iso(received_at)
        )
        if ended is None or ended < cutoff:
            continue

        host = summ.get("host")
        site_type = summ.get("siteType")
        segments.append(
            {
                "segmentId": d.get("segmentId"),
                "url": d.get("url"),
                "title": d.get("title"),
                "startedAt": d.get("startedAt"),
                "endedAt": d.get("endedAt"),
                "durationSeconds": d.get("durationSeconds"),
                "eventCount": d.get("eventCount"),
                "endedBecause": d.get("endedBecause"),
                "host": host,
                "siteType": site_type,
                "keywords": summ.get("keywords") or [],
                "keyExcerpts": summ.get("keyExcerpts") or [],
                "category": _classify(host, site_type),
                "_end": ended,  # internal sort key, stripped before return
            }
        )

    segments.sort(key=lambda s: s["_end"], reverse=True)  # newest first

    total = prod = dist = neut = 0.0
    host_agg = {}
    for s in segments:
        try:
            dur = float(s.get("durationSeconds") or 0)
        except Exception:
            dur = 0.0
        total += dur
        cat = s["category"]
        if cat == "productive":
            prod += dur
        elif cat == "distracting":
            dist += dur
        else:
            neut += dur
        h = s.get("host") or "(unknown)"
        agg = host_agg.setdefault(
            h, {"host": h, "segments": 0, "seconds": 0.0}
        )
        agg["segments"] += 1
        agg["seconds"] += dur

    top_hosts = sorted(
        host_agg.values(), key=lambda x: x["seconds"], reverse=True
    )[:5]
    for a in top_hosts:
        a["seconds"] = round(a["seconds"], 2)

    for s in segments:
        s.pop("_end", None)

    return {
        "windowMinutes": minutes,
        "segmentCount": len(segments),
        "totalDurationSeconds": round(total, 2),
        "totalProductiveSeconds": round(prod, 2),
        "totalDistractingSeconds": round(dist, 2),
        "totalNeutralSeconds": round(neut, 2),
        "topHosts": top_hosts,
        "segments": segments,
    }


def _writer_loop():
    """Single writer thread: drain queue, commit in batches."""
    conn = _connect()
    stopping = False
    try:
        while not stopping:
            try:
                first = _q.get()  # blocks until something arrives
            except Exception:
                continue
            if first is _SENTINEL:
                break

            batch = [first]
            deadline = time.monotonic() + FLUSH_INTERVAL
            while len(batch) < BATCH_MAX:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    item = _q.get(timeout=remaining)
                except queue.Empty:
                    break
                if item is _SENTINEL:
                    stopping = True
                    break
                batch.append(item)

            if batch:
                try:
                    conn.executemany(
                        "INSERT INTO logs "
                        "(received_at, ts, source, event, data) "
                        "VALUES (?, ?, ?, ?, ?)",
                        batch,
                    )
                    conn.commit()
                    _stats["written"] += len(batch)
                except Exception as e:  # never let the writer die
                    print(f"[sink] batch write failed: {e!r}")

            # After a batch that saved any SEGMENT ENDED row, emit the
            # rolling 15-min context (debug helper). Isolated so it can
            # never crash the writer.
            if batch and any(b[3] == "SEGMENT ENDED" for b in batch):
                try:
                    ctx = get_recent_segments(15)
                    colour = _COLOR.get("backend", "")
                    print(
                        f"{colour}[NeuroFlow:backend] "
                        f"RECENT 15 MIN CONTEXT →{_RESET}"
                    )
                    print(
                        json.dumps(
                            ctx, indent=2, ensure_ascii=False, default=str
                        )
                    )
                    print()
                except Exception as e:
                    print(f"[sink] recent-context failed: {e!r}")
    finally:
        conn.close()


@asynccontextmanager
async def lifespan(app: FastAPI):
    t = threading.Thread(target=_writer_loop, name="nf-writer", daemon=True)
    t.start()
    print(f"[sink] SQLite → {DB_PATH}  (WAL, batched)")
    try:
        yield
    finally:
        _q.put(_SENTINEL)  # flush remaining, then exit
        t.join(timeout=5)


app = FastAPI(title="NeuroFlow Log Sink", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health():
    return {"ok": True}


@app.get("/stats")
def stats():
    return {**_stats, "queued": _q.qsize()}


def _sync_insert(received_at, ts, source, event, payload):
    """Synchronous single-row insert. Used in the SEGMENT ENDED path so
    the row is queryable immediately (the batched writer is async). Own
    short-lived connection; WAL lets this coexist with the writer."""
    try:
        conn = sqlite3.connect(DB_PATH)
        try:
            conn.execute("PRAGMA busy_timeout=5000;")
            conn.execute(
                "INSERT INTO logs "
                "(received_at, ts, source, event, data) "
                "VALUES (?, ?, ?, ?, ?)",
                (received_at, ts, source, event, payload),
            )
            conn.commit()
            _stats["written"] += 1
        finally:
            conn.close()
    except Exception as e:
        print(f"[sink] sync insert failed: {e!r}")


def _emit(source, header, obj):
    colour = _COLOR.get(source, "")
    print(f"{colour}[NeuroFlow:{source}] {header} →{_RESET}")
    print(json.dumps(obj, indent=2, ensure_ascii=False, default=str))
    print()


def _handle_segment_ended(received_at, ts, data, payload):
    """Save segment → build packet → run Jac agents → persist + return
    the decision. Runs in a threadpool (blocking I/O + agent run)."""
    # 1. Persist the SEGMENT ENDED event first so step 2 can see it.
    _sync_insert(received_at, ts, "rrweb", "SEGMENT ENDED", payload)

    # 2. Recent 15-minute context (also preserves the prior
    #    RECENT 15 MIN CONTEXT console output).
    ctx = get_recent_segments(15)
    _emit("backend", "RECENT 15 MIN CONTEXT", ctx)

    summ = data.get("summary") or {}
    cur_id = data.get("segmentId")

    # 3. Build the agent packet.
    packet = {
        "currentSegment": {
            "segmentId": cur_id,
            "tabId": data.get("tabId"),
            "host": summ.get("host"),
            "siteType": summ.get("siteType"),
            "title": data.get("title"),
            "url": data.get("url"),
            "durationSeconds": data.get("durationSeconds"),
            "keywords": summ.get("keywords") or [],
            "keyExcerpts": summ.get("keyExcerpts") or [],
        },
        "recentSegments": [
            {
                "host": s.get("host"),
                "siteType": s.get("siteType"),
                "title": s.get("title"),
                "durationSeconds": s.get("durationSeconds"),
                "keywords": s.get("keywords") or [],
            }
            for s in ctx.get("segments", [])
            if s.get("segmentId") != cur_id
        ],
        "rollingStats": {
            "segmentCount": ctx.get("segmentCount", 0),
            "totalDurationSeconds": ctx.get("totalDurationSeconds", 0),
            "totalProductiveSeconds": ctx.get("totalProductiveSeconds", 0),
            "totalDistractingSeconds": ctx.get(
                "totalDistractingSeconds", 0
            ),
            "totalNeutralSeconds": ctx.get("totalNeutralSeconds", 0),
            "topHosts": [
                h.get("host") for h in ctx.get("topHosts", [])
            ],
        },
    }
    _emit("backend", "AGENT PACKET", packet)

    # 4. Context Agent → Decision Agent.
    decision = run_neuroflow_agents(packet)

    # 5. Log + persist the decision, then return it to the extension.
    _emit("backend", "AGENT DECISION", decision)
    try:
        dec_payload = json.dumps(decision, ensure_ascii=False, default=str)
    except Exception:
        dec_payload = json.dumps({"_repr": repr(decision)})
    _sync_insert(
        datetime.now(timezone.utc).isoformat(), ts,
        "agent", "AGENT DECISION", dec_payload,
    )
    return decision


@app.post("/log")
async def log(req: Request):
    try:
        body = await req.json()
    except Exception:
        return {"ok": False, "reason": "bad_json"}

    source = str(body.get("source", "bg"))
    event = str(body.get("event", ""))
    data = body.get("data", {})
    ts = body.get("ts") or datetime.now(timezone.utc).isoformat()
    received_at = datetime.now(timezone.utc).isoformat()
    _stats["received"] += 1

    # Console (unchanged) — real-time visibility.
    colour = _COLOR.get(source, "")
    print(f"{colour}[NeuroFlow:{source}] {event} →{_RESET} "
          f"{_DIM}{ts}{_RESET}")
    try:
        payload = json.dumps(data, ensure_ascii=False, default=str)
    except Exception:
        payload = json.dumps({"_repr": repr(data)})
    try:
        print(json.dumps(json.loads(payload), indent=2, ensure_ascii=False))
    except Exception:
        print(payload)
    print()

    # SEGMENT ENDED → synchronous agent pipeline: the extension waits
    # for the decision. Every other event keeps the fast fire-and-forget
    # queue path, so existing behaviour/throughput is unchanged.
    if event == "SEGMENT ENDED":
        return await run_in_threadpool(
            _handle_segment_ended, received_at, ts, data, payload
        )

    # DB: enqueue and return. Never block the request on disk I/O.
    row = (received_at, ts, source, event, payload)
    try:
        _q.put_nowait(row)
    except queue.Full:
        # Backpressure: drop rather than stall the extension. A log
        # sink losing a row under extreme burst is acceptable; losing
        # responsiveness is not.
        _stats["dropped"] += 1

    return {"ok": True}


if __name__ == "__main__":
    import uvicorn

    print("NeuroFlow log sink → http://localhost:8080  (Ctrl+C to stop)")
    uvicorn.run(app, host="127.0.0.1", port=8080)
