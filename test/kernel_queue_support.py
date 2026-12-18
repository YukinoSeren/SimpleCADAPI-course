"""A marimo kernel bridge whose scratch transport runs each snippet in this process.

The queue, the send authorization, the query snippets and their readers are the real ones (:class:`MarimoKernel`); only
the HTTP call to marimo (``_execute``) is replaced: the snippet runs here, with ``print`` collected as marimo's stdout.
A test holds the inner call with :attr:`InProcessKernel.gate` to fix the order the calls take.
"""

from __future__ import annotations

import io
import threading
from pathlib import Path
from typing import Callable

from simplecadapi.editor.kernel import MarimoKernel


def run_snippet(code: str) -> dict:
    """Run a scratch snippet as the kernel would: ``{success, output, log}`` with what it printed in ``log``."""
    out = io.StringIO()

    def collect(*values: object, sep: str = " ", end: str = "\n", file: object = None, flush: bool = False) -> None:
        out.write(sep.join(str(value) for value in values) + end)

    try:
        exec(compile(code, "<scratch>", "exec"), {"__name__": "__scratch__", "print": collect})  # noqa: S102 - the kernel's own snippets
    except Exception as error:  # noqa: BLE001 - marimo reports a failing scratch cell the same way
        out.write(f"{type(error).__name__}: {error}\n")
        return {"success": False, "output": "", "log": out.getvalue()}
    return {"success": True, "output": "", "log": out.getvalue()}


class InProcessKernel(MarimoKernel):
    """The kernel bridge with its queue, running the snippets in this process (never started: no marimo)."""

    def __init__(self, workspace: Path) -> None:
        super().__init__(Path(workspace) / "notebook.py", server_port=40000)
        self.calls: list[str] = []
        """The label of each inner call, in the order the kernel received them."""
        self.gate: Callable[[str, str], None] | None = None
        """Called with (label, code) as each inner call starts, on the worker: block in it to hold the kernel busy."""
        self.lock = threading.Lock()

    @property
    def alive(self) -> bool:
        return not self._stop.is_set()

    def _execute(self, code: str, timeout: float | None) -> dict:
        label = _label_of_code(code)
        with self.lock:
            self.calls.append(label)
        gate = self.gate
        if gate is not None:
            gate(label, code)
        return run_snippet(code)


def _label_of_code(code: str) -> str:
    if "describe_resolution" in code:
        return "binding.resolve"
    if "preview_refined" in code:
        return "lod.refine"
    if "preview_entity_info" in code:
        return "entity.info"
    return code.strip().splitlines()[0][:40] if code.strip() else "scratch"
