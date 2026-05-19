"""
Real LLM client for the NeuroFlow Jac agents (Gemini via litellm).

The Jac workflow orchestrates the two agent stages and calls llm_json()
for the actual reasoning. There is NO deterministic decision fallback:
if the model is unreachable or returns non-JSON, this raises and the
request fails loudly (the extension must never act on a fabricated
decision).

Requires a Gemini key:  export GEMINI_API_KEY=...
Model override:         export NEUROFLOW_LLM_MODEL=gemini/gemini-2.5-flash
"""

from __future__ import annotations

import json
import os
import re

def _load_dotenv() -> None:
    """Load neuroflow-backend/.env into os.environ (real env wins).
    Runs for both the server-spawned `jac` subprocess and a direct
    `jac run`, since both import this module."""
    path = os.path.join(os.path.dirname(__file__), ".env")
    try:
        with open(path) as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
    except FileNotFoundError:
        pass


_load_dotenv()

_FENCE = re.compile(r"```(?:json)?", re.IGNORECASE)


def _extract_json(text: str) -> dict:
    """Tolerate markdown fences / prose around the JSON object."""
    t = _FENCE.sub("", text or "").replace("```", "").strip()
    i, j = t.find("{"), t.rfind("}")
    if i == -1 or j == -1 or j < i:
        raise RuntimeError(f"LLM returned no JSON object: {text!r}")
    return json.loads(t[i : j + 1])


def llm_json(system: str, user: str) -> dict:
    """One real LLM call returning a parsed JSON object. Raises on any
    failure — never returns a fabricated/deterministic decision."""
    if not (os.environ.get("GEMINI_API_KEY")
            or os.environ.get("GOOGLE_API_KEY")):
        raise RuntimeError(
            "GEMINI_API_KEY not set — real LLM agents require a Gemini "
            "API key (export GEMINI_API_KEY=...)."
        )

    import litellm  # imported lazily; heavy

    # gemini-2.5-flash has free-tier quota on this project
    # (flash-lite was limit:0). Override via NEUROFLOW_LLM_MODEL.
    model = os.environ.get(
        "NEUROFLOW_LLM_MODEL", "gemini/gemini-2.5-flash"
    )
    messages = [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]

    try:
        resp = litellm.completion(
            model=model,
            messages=messages,
            temperature=0.2,
            response_format={"type": "json_object"},
        )
    except Exception:
        # Some model/proxy combos reject response_format. Retry without
        # it — still a real LLM call, prompt also demands JSON-only.
        resp = litellm.completion(
            model=model, messages=messages, temperature=0.2
        )

    content = resp.choices[0].message.content
    return _extract_json(content)
