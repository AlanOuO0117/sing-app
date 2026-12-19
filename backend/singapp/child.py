"""Heavy work runs in child processes, never in the backend process.

The audio callbacks are Python: they share one GIL with every thread of the backend.
Seconds of PyTorch, Demucs or whole-song analysis in this process keep the callback
from its ~3 ms deadline and the headphones crackle (measured on the Scarlett: ~90
clicks while the separation model loaded at startup). A child process has its own GIL.
"""

from __future__ import annotations

import os
import subprocess
import sys

from .config import BACKEND_DIR

_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
# Windows: below the audio's priority, and no console window.
_FLAGS = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0) | _NO_WINDOW


def start(args: list[str], stdin_text: str = "", background: bool = True) -> subprocess.Popen[str]:
    """`python -m <args>` in the backend folder; stdin_text is written and closed.
    Its output (stdout and stderr together) is read line by line as UTF-8.
    `background`: below normal priority (not for work that must keep up live)."""
    proc = subprocess.Popen(
        [sys.executable, "-m", *args],
        cwd=BACKEND_DIR,
        env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        creationflags=_FLAGS if background else _NO_WINDOW,
    )
    assert proc.stdin is not None
    try:
        proc.stdin.write(stdin_text)
        proc.stdin.close()
    except OSError:
        pass  # it already exited: its output says why
    return proc


def kill_tree(proc: subprocess.Popen[str]) -> None:
    """Stop a child and everything it started. On Windows the venv's python.exe is a
    launcher with the real interpreter as its child (and songviz has worker processes
    under that): killing only the launcher would leave them running."""
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, creationflags=_NO_WINDOW)
    else:
        proc.kill()
