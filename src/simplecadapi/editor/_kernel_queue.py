"""Dispatch one scratch transport at a time for a marimo kernel (the shared query queue, design item 13).

The queue is the single entry that orders a kernel's scratch calls.  Every call is an :class:`ExecutionTicket`:

* :meth:`KernelExecutionQueue.enqueue` appends a ticket, or puts it in place of the pending ticket of the same section
  scope (client session, model binding, section interaction).  The new ticket inherits only the place: it has its own
  id and request.  A ticket of a section scope whose ``request_id`` is not newer than one the queue already accepted for
  that scope is refused at once (``superseded``).
* A worker *claims* the first pending ticket, then asks the queue for the *send authorization*.  A ticket whose caller
  went away meanwhile (:meth:`ExecutionTicket.cancel`), whose ``validate`` refuses it (the binding moved on) or whose
  queue was closed ends there: the kernel never sees it.  An authorized ticket gets an inner execution id, and the
  worker makes exactly one inner call and owns it to its end, whoever still waits for it.
* Accepting, replacing, cancelling, claiming and authorizing all happen under one lock: :attr:`events` lists them in
  the order the server made them effective, with the inner call's start and end.
"""

from __future__ import annotations

import itertools
import threading
import time
from collections import OrderedDict, deque
from concurrent.futures import Future
from contextlib import contextmanager
from typing import Any, Callable, Iterator, Mapping, NamedTuple


class KernelError(RuntimeError):
    pass


class KernelStopped(KernelError):
    """The kernel stopped (another notebook was opened, the editor exits) before the call was sent."""


class KernelExecutionSuperseded(KernelError):
    """A newer request of the same section scope took the call's place, or was accepted before it."""


class KernelExecutionCancelled(KernelError):
    """The caller went away (its HTTP request disconnected, it timed out) before the call was sent."""


class KernelExecutionRefused(KernelError):
    """The call's ``validate`` refused it when its turn came: ``code`` says why (``stale_model``, ``not_ready``)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


# Client session, model binding, and section interaction session.
SectionExecutionScope = tuple[str, str, str]

_LATEST_KEPT = 1024
"""Section scopes whose latest accepted ``request_id`` is remembered.  Past this many, the oldest scopes with no ticket
waiting or running are let go first; a scope with a live ticket is always kept (its late older requests stay refused)."""


class QueueEvent(NamedTuple):
    """One step of one ticket, numbered in the order the queue made it effective."""

    seq: int
    event: str
    ticket: int
    label: str
    inner: int | None
    detail: dict
    at: float


class ExecutionTicket:
    """One call in a kernel's queue: its place, its state and its result (``future``).

    ``state`` is ``pending`` (waiting for its turn), ``claimed`` (taken by the worker, not sent yet), ``sent`` (the send
    authorization was granted: the inner call is the worker's) or how it ended: ``done``, ``failed``, ``cancelled``,
    ``superseded``, ``refused``, ``stopped``.
    """

    def __init__(
        self,
        queue: "KernelExecutionQueue",
        ident: int,
        run: Callable[[], Any],
        *,
        label: str,
        section_scope: SectionExecutionScope | None,
        request_id: int | None,
        validate: Callable[[], BaseException | None] | None,
    ) -> None:
        self.id = ident
        self.label = label
        self.section_scope = section_scope
        self.request_id = request_id
        self.future: Future[Any] = Future()
        self.state = "pending"
        self.inner_id: int | None = None
        self.cancel_reason: str | None = None
        self._queue = queue
        self._run = run
        self._validate = validate

    @property
    def key(self) -> object:
        return self.section_scope if self.section_scope is not None else self

    def cancel(self, reason: str = "cancelled") -> str:
        """The caller no longer waits: see :meth:`KernelExecutionQueue.cancel`."""
        return self._queue.cancel(self, reason)

    def note(self, event: str, **detail: Any) -> None:
        """Log what the caller did with the ticket (it answered, it found its page gone)."""
        self._queue.note(self, event, **detail)

    def is_latest(self) -> bool:
        return self._queue.is_latest(self)

    def result(self, timeout: float | None = None) -> Any:
        return self.future.result(timeout)

    def done(self) -> bool:
        return self.future.done()

    def __repr__(self) -> str:
        return f"<ExecutionTicket q{self.id} {self.label or '-'} {self.state}>"


class KernelExecutionQueue:
    def __init__(self, *, log_size: int = 512) -> None:
        self._condition = threading.Condition()
        self._pending: OrderedDict[object, ExecutionTicket] = OrderedDict()
        self._latest: OrderedDict[SectionExecutionScope, int] = OrderedDict()
        self._live: dict[SectionExecutionScope, int] = {}
        """How many accepted tickets of each section scope have not ended yet."""
        self._working = False
        self._closed = False
        self._paused = 0
        self._tickets = itertools.count(1)
        self._inner = itertools.count(1)
        self._seq = itertools.count(1)
        self._events: deque[QueueEvent] = deque(maxlen=log_size)
        self.listener: Callable[[QueueEvent], None] | None = None
        """Told every event as it is logged (under the queue's lock: it must not block or call back into the queue)."""
        self.checkpoint: Callable[[str, ExecutionTicket], None] | None = None
        """Called on the worker, outside the lock, at ``claimed`` (before the send authorization is asked for) and at
        ``sent`` (granted, before the inner call starts): the two places a test holds a ticket at with a barrier."""

    # -- callers ---------------------------------------------------------------------

    def submit(self, run: Callable[[], dict], section_scope: SectionExecutionScope | None = None) -> Future[dict]:
        """Append a call or replace an older pending call in the same section scope in place."""
        return self.enqueue(run, section_scope=section_scope).future

    def enqueue(
        self,
        run: Callable[[], Any],
        *,
        section_scope: SectionExecutionScope | None = None,
        request_id: int | None = None,
        label: str = "",
        validate: Callable[[], BaseException | None] | None = None,
        origin: Mapping[str, Any] | None = None,
    ) -> ExecutionTicket:
        """Queue *run* as a new ticket (see the module docstring for *section_scope* and *request_id*).

        *validate* runs on the worker when the ticket's turn comes, before the send authorization: an exception it
        returns ends the ticket with that error and the kernel is not called.  *origin* (the outer request: its route
        and request id) is logged with the ticket's first event.
        """
        first = dict(origin) if origin is not None else ({"request_id": request_id} if request_id is not None else {})
        ending: list[tuple[ExecutionTicket, BaseException]] = []
        with self._condition:
            if self._closed:
                raise KernelStopped("kernel has stopped")
            ticket = ExecutionTicket(
                self, next(self._tickets), run, label=label, section_scope=section_scope, request_id=request_id, validate=validate
            )
            latest = self._latest.get(section_scope) if section_scope is not None and request_id is not None else None
            if latest is not None and request_id is not None and request_id <= latest:
                ticket.state = "superseded"
                self._log("refused-older", ticket, **first, latest=latest)
                ending.append((ticket, KernelExecutionSuperseded("a newer request of this section session was accepted")))
            else:
                if section_scope is not None and request_id is not None:
                    self._latest[section_scope] = request_id
                    self._latest.move_to_end(section_scope)
                    self._live[section_scope] = self._live.get(section_scope, 0) + 1
                    self._trim_latest()
                previous = self._pending.get(ticket.key)
                self._pending[ticket.key] = ticket  # an existing key keeps its place
                if previous is not None:
                    previous.state = "superseded"
                    self._log("superseded", previous, by=ticket.id)
                    ending.append((previous, KernelExecutionSuperseded("section execution superseded")))
                position = list(self._pending).index(ticket.key)
                self._log("queued", ticket, position=position, replaced=previous.id if previous is not None else None, **first)
                if not self._working:
                    self._working = True
                    threading.Thread(target=self._drain, name="marimo-bridge-execute", daemon=True).start()
        for ended, error in ending:
            self._reject(ended.future, error)
        if ticket.state == "pending":
            ticket.future.add_done_callback(lambda done: self._discard_if_cancelled(ticket, done))
            if section_scope is not None and request_id is not None:
                ticket.future.add_done_callback(lambda _: self._release_scope(section_scope))
        return ticket

    def cancel(self, ticket: ExecutionTicket, reason: str = "cancelled") -> str:
        """Register that *ticket*'s caller went away; what that changed:

        * ``removed``: the ticket was waiting; it leaves the queue (its place is freed) and ends ``cancelled``;
        * ``before-send``: the worker claimed it but was not authorized to send it yet; the authorization refuses it;
        * ``sent``: the inner call was authorized; the worker carries it to its end and nobody reads the result;
        * ``ended``: it had already ended (a newer request superseded it, it was refused, it finished).
        """
        with self._condition:
            if ticket.state == "pending":
                if self._pending.get(ticket.key) is ticket:
                    del self._pending[ticket.key]
                ticket.state = "cancelled"
                effect = "removed"
            elif ticket.state == "claimed":
                effect = "before-send"
            elif ticket.state == "sent":
                effect = "sent"
            else:
                effect = "ended"
            if ticket.cancel_reason is None and effect != "ended":
                ticket.cancel_reason = reason
            self._log("cancel", ticket, reason=reason, effect=effect)
        if effect == "removed":
            self._reject(ticket.future, KernelExecutionCancelled(f"cancelled before it was sent ({reason})"))
        return effect

    def note(self, ticket: ExecutionTicket, event: str, **detail: Any) -> None:
        with self._condition:
            self._log(event, ticket, **detail)

    def is_latest(self, ticket: ExecutionTicket) -> bool:
        """Whether no newer request of *ticket*'s section scope was accepted (always true outside a section scope)."""
        if ticket.section_scope is None or ticket.request_id is None:
            return True
        with self._condition:
            latest = self._latest.get(ticket.section_scope)
            return latest is None or latest <= ticket.request_id

    @property
    def events(self) -> list[QueueEvent]:
        """The latest events, oldest first."""
        with self._condition:
            return list(self._events)

    def close(self) -> None:
        """Reject waiting calls. Kernel shutdown itself will close the active transport."""
        with self._condition:
            self._closed = True
            pending, self._pending = self._pending, OrderedDict()
            for ticket in pending.values():
                ticket.state = "stopped"
                self._log("stopped", ticket)
            self._condition.notify_all()
        for ticket in pending.values():
            self._reject(ticket.future, KernelStopped("kernel has stopped"))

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

    # -- internals ---------------------------------------------------------------------

    def _log(self, event: str, ticket: ExecutionTicket, **detail: Any) -> None:
        entry = QueueEvent(next(self._seq), event, ticket.id, ticket.label, ticket.inner_id, detail, time.monotonic())
        self._events.append(entry)
        listener = self.listener
        if listener is not None:
            try:
                listener(entry)
            except Exception:  # noqa: BLE001 - a diagnostic must not break the queue
                pass

    def _trim_latest(self) -> None:
        """Let go of the oldest remembered scopes past :data:`_LATEST_KEPT`, never one with a live ticket."""
        excess = len(self._latest) - _LATEST_KEPT
        if excess <= 0:
            return
        idle = [scope for scope in self._latest if not self._live.get(scope)][:excess]
        for scope in idle:
            del self._latest[scope]

    def _release_scope(self, scope: SectionExecutionScope) -> None:
        """One accepted ticket of *scope* ended (however it ended)."""
        with self._condition:
            left = self._live.get(scope, 0) - 1
            if left > 0:
                self._live[scope] = left
            else:
                self._live.pop(scope, None)
                self._trim_latest()

    def _discard_if_cancelled(self, ticket: ExecutionTicket, done: Future[Any]) -> None:
        """A caller cancelled the future itself (``Future.cancel``) while the ticket waited: drop it from the queue."""
        if not done.cancelled():
            return
        with self._condition:
            if ticket.state != "pending":
                return
            if self._pending.get(ticket.key) is ticket:
                del self._pending[ticket.key]
            ticket.state = "cancelled"
            ticket.cancel_reason = ticket.cancel_reason or "future cancelled"
            self._log("cancel", ticket, reason=ticket.cancel_reason, effect="removed")

    @staticmethod
    def _reject(future: Future[Any], error: BaseException) -> None:
        if future.set_running_or_notify_cancel():
            future.set_exception(error)

    def _hold(self, stage: str, ticket: ExecutionTicket) -> None:
        checkpoint = self.checkpoint
        if checkpoint is not None:
            try:
                checkpoint(stage, ticket)
            except Exception as error:  # noqa: BLE001 - the worker must go on (a barrier that timed out)
                self.note(ticket, "checkpoint-error", stage=stage, error=type(error).__name__)

    def _authorize(self, ticket: ExecutionTicket) -> BaseException | None:
        """Grant or refuse the send authorization of the claimed *ticket*: the refusal, or ``None`` when granted."""
        refusal: BaseException | None = None
        if ticket._validate is not None:
            try:
                refusal = ticket._validate()
            except Exception as error:  # noqa: BLE001 - a check that fails refuses the call
                refusal = error
        with self._condition:
            if ticket.cancel_reason is not None:
                ticket.state = "cancelled"
                refusal = KernelExecutionCancelled(f"cancelled before it was sent ({ticket.cancel_reason})")
            elif self._closed:
                ticket.state, refusal = "stopped", KernelStopped("kernel has stopped")
            elif refusal is not None:
                ticket.state = "refused"
            else:
                ticket.state = "sent"
                ticket.inner_id = next(self._inner)
                self._log("sent", ticket)
                return None
            self._log("refused", ticket, state=ticket.state, reason=getattr(refusal, "code", type(refusal).__name__))
        return refusal

    def _drain(self) -> None:
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._closed or not self._paused)
                if not self._pending:
                    self._working = False
                    return
                _, ticket = self._pending.popitem(last=False)
                if not ticket.future.set_running_or_notify_cancel():
                    ticket.state = "cancelled"
                    continue
                ticket.state = "claimed"
                self._log("claimed", ticket)
            self._hold("claimed", ticket)
            refusal = self._authorize(ticket)
            if refusal is not None:
                ticket.future.set_exception(refusal)
                continue
            self._hold("sent", ticket)
            self.note(ticket, "inner-start")
            try:
                result = ticket._run()
            except BaseException as error:
                with self._condition:
                    ticket.state = "failed"
                    self._log("inner-end", ticket, outcome=type(error).__name__)
                ticket.future.set_exception(error)
            else:
                with self._condition:
                    ticket.state = "done"
                    self._log("inner-end", ticket, outcome="ok")
                ticket.future.set_result(result)
