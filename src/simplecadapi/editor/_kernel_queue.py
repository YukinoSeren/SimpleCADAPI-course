"""Dispatch one scratch transport at a time for a marimo kernel."""

from __future__ import annotations

import threading
from collections import OrderedDict
from concurrent.futures import Future
from contextlib import contextmanager
from typing import Callable, Iterator


class KernelError(RuntimeError):
    pass


class KernelExecutionSuperseded(KernelError):
    pass


# Client session, model binding, and section interaction session.
SectionExecutionScope = tuple[str, str, str]


class KernelExecutionQueue:
    def __init__(self) -> None:
        self._condition = threading.Condition()
        self._pending: OrderedDict[object, tuple[Callable[[], dict], Future[dict]]] = OrderedDict()
        self._working = False
        self._closed = False
        self._paused = 0

    def submit(self, run: Callable[[], dict], section_scope: SectionExecutionScope | None = None) -> Future[dict]:
        """Append a call or replace an older pending call in the same section scope in place."""
        key = section_scope if section_scope is not None else object()
        future: Future[dict] = Future()
        with self._condition:
            if self._closed:
                raise KernelError("kernel has stopped")
            previous = self._pending.get(key)
            self._pending[key] = (run, future)
            if not self._working:
                self._working = True
                threading.Thread(target=self._drain, name="marimo-bridge-execute", daemon=True).start()
        if previous is not None:
            self._reject(previous[1], KernelExecutionSuperseded("section execution superseded"))

        def discard_if_cancelled(done: Future[dict]) -> None:
            if done.cancelled():
                with self._condition:
                    pending = self._pending.get(key)
                    if pending is not None and pending[1] is done:
                        del self._pending[key]

        future.add_done_callback(discard_if_cancelled)
        return future

    def close(self) -> None:
        """Reject waiting calls. Kernel shutdown itself will close the active transport."""
        with self._condition:
            self._closed = True
            pending, self._pending = self._pending, OrderedDict()
            self._condition.notify_all()
        for _, future in pending.values():
            self._reject(future, KernelError("kernel has stopped"))

    @contextmanager
    def pause_dispatch(self) -> Iterator[None]:
        """Let an out-of-band interrupt reach marimo before the next transport starts."""
        with self._condition:
            self._paused += 1
        try:
            yield
        finally:
            with self._condition:
                self._paused -= 1
                self._condition.notify_all()

    @staticmethod
    def _reject(future: Future[dict], error: KernelError) -> None:
        if future.set_running_or_notify_cancel():
            future.set_exception(error)

    def _drain(self) -> None:
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._closed or not self._paused)
                if not self._pending:
                    self._working = False
                    return
                _, (run, future) = self._pending.popitem(last=False)
                if not future.set_running_or_notify_cancel():
                    continue
            try:
                result = run()
            except BaseException as error:
                future.set_exception(error)
            else:
                future.set_result(result)
