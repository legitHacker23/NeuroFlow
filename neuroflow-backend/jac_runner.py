"""
Python → Jac bridge for the NeuroFlow agent workflow.

    run_neuroflow_agents(agent_packet) -> final decision dict

REAL JAC ONLY. There is no Python fallback. The Context Agent and the
Decision Agent run inside neuroflow_agents.jac via the `jac` CLI. If Jac
fails for any reason this raises — the backend does not fabricate a
decision.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).parent
_JAC_FILE = _HERE / "neuroflow_agents.jac"


def _jac_executable() -> str:
    """Resolve the `jac` CLI from the running interpreter's venv first."""
    sibling = Path(sys.executable).parent / "jac"
    if sibling.exists():
        return str(sibling)
    found = shutil.which("jac")
    if found:
        return found
    raise RuntimeError("jac CLI not found (looked in venv bin and PATH)")


def run_neuroflow_agents(agent_packet: dict) -> dict:
    """Run Context Agent → Decision Agent in Jac. Returns the final
    decision dict. Raises RuntimeError on any Jac failure."""
    fd, pkt_path = tempfile.mkstemp(suffix=".json", prefix="nf_pkt_")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(agent_packet, f)

        env = dict(os.environ, NEUROFLOW_PACKET=pkt_path)
        try:
            proc = subprocess.run(
                [_jac_executable(), "run", str(_JAC_FILE)],
                capture_output=True,
                text=True,
                env=env,
                cwd=str(_HERE),
                timeout=30,
            )
        except Exception as e:
            print("[NeuroFlow:jac] REAL JAC WORKFLOW FAILED")
            raise RuntimeError(f"could not invoke jac: {e!r}") from e

        if proc.returncode != 0:
            print("[NeuroFlow:jac] REAL JAC WORKFLOW FAILED")
            raise RuntimeError(
                f"jac exited {proc.returncode}: "
                f"{proc.stderr.strip() or proc.stdout.strip()}"
            )

        json_lines = [
            ln for ln in proc.stdout.splitlines()
            if ln.strip().startswith("{")
        ]
        if not json_lines:
            print("[NeuroFlow:jac] REAL JAC WORKFLOW FAILED")
            raise RuntimeError(
                f"jac produced no decision JSON. stdout="
                f"{proc.stdout.strip()!r} stderr={proc.stderr.strip()!r}"
            )

        try:
            decision = json.loads(json_lines[-1])
        except json.JSONDecodeError as e:
            print("[NeuroFlow:jac] REAL JAC WORKFLOW FAILED")
            raise RuntimeError(
                f"jac decision not valid JSON: {json_lines[-1]!r}"
            ) from e

        print("[NeuroFlow:jac] REAL JAC WORKFLOW RAN")
        return decision
    finally:
        try:
            os.unlink(pkt_path)
        except OSError:
            pass
