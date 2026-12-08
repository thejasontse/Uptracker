"""Run the Node-side graph harnesses from pytest.

The repo has no JS tooling (no package.json), so these are plain-Node scripts
under tests/js/ that import the real app modules and the untouched vendor
library. They cover behaviour that only exists in JavaScript — the model merge /
status-colour path and the shape of the vendor's public API — and would otherwise
be invisible to the Python suite.

Skipped when `node` is not on PATH so environments without it stay green.
"""
import shutil
import subprocess
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parent.parent
SCRIPTS = ["tests/js/graph_colors.mjs", "tests/js/graph_public_api.mjs"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node not available")
@pytest.mark.parametrize("script", SCRIPTS)
def test_graph_js(script):
    proc = subprocess.run(
        ["node", script], cwd=BASE, capture_output=True, text=True, timeout=120,
    )
    assert proc.returncode == 0, f"{script} failed\nstdout:\n{proc.stdout}\nstderr:\n{proc.stderr}"
    assert "FAIL" not in proc.stdout, f"{script} reported a failing assertion:\n{proc.stdout}"
