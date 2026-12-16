"""The editor's publish state: which session a model belongs to, whether it can be queried, and its explode plan.

Every frame a page receives about the model carries one immutable :class:`Composite` (design: docs/designs/zxr.md,
section 3.5; the shared field names are those of the course's reviewed interface table for the current session and
publish, and of ``simplecadapi/contracts/inspection-http-1.schema.json``).  It says:

* the session: ``server_instance_id`` (a new server process), ``workspace_id`` / ``notebook_key``,
  ``activation_epoch`` (each time a notebook is opened, even the same one again) and ``kernel_epoch`` (each kernel the
  server adopts for that activation).  Counters are compared only within one server instance.
* the publish: ``model_publish_id`` numbers the kernel's publish attempts within one kernel epoch (a resend of the same
  attempt keeps its number) and ``publish_status`` says how the latest attempt ended: ``complete``, ``partial`` (the
  model before a failing cell), ``no_product``, ``failed``, ``unknown`` (the server cannot tell whether it was
  accepted) or ``waiting`` (nothing yet in this kernel epoch).
* the binding: ``binding_id`` names the accepted complete model of the current kernel, new for every accepted attempt
  even when the geometry is the same, and new again when an attempt whose binding was revoked is sent once more (an id
  is never given out twice, so a confirmation of a revoked binding can never match a later one).  It starts
  ``pending``: the model is complete and shown, but nobody has yet confirmed that it can be queried.  It becomes
  ``ready`` only when :meth:`PublishState.confirm_binding` is called with that same id (the server calls it when the
  kernel reports that its native instance resolver holds that binding, E-02c; until then a binding stays ``pending``),
  and :meth:`PublishState.revoke_binding` drops it.  A picture from the disk cache, a
  partial model or a model of an older kernel is ``display_only``; nothing is ``none``.  Exact queries (measure,
  section) are allowed only on a ``ready`` binding of a ``complete`` publish, and a page also waits until its viewport
  shows that same model.
* the plan: ``plan_status`` (``absent``, ``ready``, ``invalid``, or ``waiting`` while there is no ready binding),
  ``plan_revision`` and the resolved plan or its error.  A plan change does not change the model.
* ``transport_seq``: one counter per server instance, raised by every new state.  A page applies a state only if its
  sequence is not older than the one it holds; a frame may be sent again (a replay, a resync) with the same sequence.

The server checks a publish against the session twice: when the kernel's POST arrives (its token names the attempt it
was given) and when the result is committed, under the same lock that guards the model, so a POST of an older kernel or
an older activation changes nothing.
"""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from typing import Any, Literal

SCHEMA = "sca-preview-state-2"

PublishStatus = Literal["waiting", "complete", "partial", "no_product", "failed", "unknown"]
BindingStatus = Literal["none", "display_only", "pending", "ready"]
PlanStatus = Literal["waiting", "absent", "ready", "invalid"]
ModelSource = Literal["none", "cache", "kernel", "external"]


def workspace_id_of(workspace: str) -> str:
    """A stable short id of a workspace directory (its resolved path, hashed)."""
    return hashlib.sha256(workspace.encode("utf-8")).hexdigest()[:16]


@dataclass(frozen=True)
class Composite:
    """One immutable state of the published model (see the module docstring for each field)."""

    server_instance_id: str
    workspace_id: str
    notebook_key: str | None
    activation_epoch: int
    kernel_epoch: int
    transport_seq: int
    model_publish_id: int = 0
    model_source: ModelSource = "none"
    publish_status: PublishStatus = "waiting"
    publish_reason: str | None = None
    binding_id: str | None = None
    binding_status: BindingStatus = "none"
    plan_status: PlanStatus = "waiting"
    plan_revision: str | None = None
    plan: Mapping[str, Any] | None = field(default=None, compare=False)
    plan_error: Mapping[str, Any] | None = field(default=None, compare=False)

    @property
    def bound(self) -> bool:
        """Whether this is a complete model of the current kernel with a binding, confirmed or not."""
        return self.publish_status == "complete" and self.binding_status in ("pending", "ready") and self.binding_id is not None

    @property
    def queryable(self) -> bool:
        """Whether exact queries may run against this model on the server side."""
        return self.publish_status == "complete" and self.binding_status == "ready" and self.binding_id is not None

    def to_wire(self) -> dict[str, Any]:
        return {
            "schema": SCHEMA,
            "server_instance_id": self.server_instance_id,
            "workspace_id": self.workspace_id,
            "notebook_key": self.notebook_key,
            "activation_epoch": self.activation_epoch,
            "kernel_epoch": self.kernel_epoch,
            "transport_seq": self.transport_seq,
            "model_publish_id": self.model_publish_id,
            "model_source": self.model_source,
            "publish_status": self.publish_status,
            "publish_reason": self.publish_reason,
            "binding_id": self.binding_id,
            "binding_status": self.binding_status,
            "plan_status": self.plan_status,
            "plan_revision": self.plan_revision,
            "plan": dict(self.plan) if self.plan is not None else None,
            "plan_error": dict(self.plan_error) if self.plan_error is not None else None,
        }


@dataclass(frozen=True)
class Attempt:
    """One publish the server asked the kernel for; its token travels on the URL the kernel POSTs to."""

    activation_epoch: int
    kernel_epoch: int
    publish_id: int

    @property
    def token(self) -> str:
        return f"{self.activation_epoch}.{self.kernel_epoch}.{self.publish_id}"

    @staticmethod
    def parse(token: str) -> Attempt | None:
        try:
            activation, kernel, publish = (int(part) for part in token.split("."))
        except ValueError:
            return None
        if min(activation, kernel, publish) < 1:
            return None
        return Attempt(activation, kernel, publish)


@dataclass(frozen=True)
class PlanState:
    status: PlanStatus = "waiting"
    revision: str | None = None
    plan: Mapping[str, Any] | None = None
    error: Mapping[str, Any] | None = None


_WAITING_PLAN = PlanState()


class PublishState:
    """The counters and the current :class:`Composite` of one editor server.

    Every method that changes the state returns the new composite (with a new ``transport_seq``), or ``None`` when it
    changed nothing.  ``lock`` is the lock the server holds while it also swaps the model, so the model and its state
    are replaced together.
    """

    def __init__(self, server_instance_id: str, workspace_id: str) -> None:
        self.lock = threading.RLock()
        self._seq = 0
        self._activation = 0
        self._kernel = 0
        self._publish = 0
        self._bindings = 0  # every binding id ever given out in this server instance (never reset)
        self._pending: Attempt | None = None  # the attempt the latest settle asked for
        self._accepted: Attempt | None = None  # the attempt whose POST the server took (in this kernel epoch)
        self._current = Composite(server_instance_id, workspace_id, None, 0, 0, 0)

    # -- reading ----------------------------------------------------------------------------

    @property
    def current(self) -> Composite:
        return self._current

    def is_current(self, attempt: Attempt) -> bool:
        """Whether a POST for *attempt* may still change the model: same activation, same kernel, latest attempt."""
        with self.lock:
            return (
                attempt.activation_epoch == self._activation
                and attempt.kernel_epoch == self._kernel
                and self._pending is not None
                and attempt.publish_id == self._pending.publish_id
            )

    # -- the session ------------------------------------------------------------------------

    def _commit(self, **changes: Any) -> Composite:
        self._seq += 1
        self._current = replace(self._current, transport_seq=self._seq, **changes)
        return self._current

    def activate(self, notebook_key: str | None) -> Composite:
        """A notebook is being opened (or opened again): a new activation, no kernel, no model."""
        with self.lock:
            self._activation += 1
            self._kernel = 0
            self._publish = 0
            self._pending = self._accepted = None
            return self._commit(
                notebook_key=notebook_key,
                activation_epoch=self._activation,
                kernel_epoch=0,
                model_publish_id=0,
                model_source="none",
                publish_status="waiting",
                publish_reason=None,
                binding_id=None,
                binding_status="none",
                **_plan_fields(_WAITING_PLAN),
            )

    def adopt_kernel(self, *, has_model: bool) -> Composite:
        """A kernel was adopted for the current activation: the previous kernel's binding is gone.

        The picture on screen (an older kernel's model, a cached one) may stay as a background (*has_model*): it is
        display only.
        """
        with self.lock:
            self._kernel += 1
            self._publish = 0
            self._pending = self._accepted = None
            source = self._current.model_source if has_model else "none"
            return self._commit(
                kernel_epoch=self._kernel,
                model_publish_id=0,
                model_source=source,
                publish_status="waiting",
                publish_reason=None,
                binding_id=None,
                binding_status="display_only" if source != "none" else "none",
                **_plan_fields(_WAITING_PLAN),
            )

    def kernel_lost(self, reason: str) -> Composite:
        """The kernel is being replaced (it died): its binding goes now, not when the next kernel is up.

        The kernel epoch moves on when the next kernel is adopted; until then no POST is current.
        """
        with self.lock:
            self._pending = self._accepted = None
            return self._commit(
                model_publish_id=0,
                model_source="none",
                publish_status="waiting",
                publish_reason=reason,
                binding_id=None,
                binding_status="none",
                **_plan_fields(_WAITING_PLAN),
            )

    def cached(self) -> Composite:
        """A model kept on disk is shown while the kernel boots: a picture, not a binding."""
        with self.lock:
            return self._commit(
                model_source="cache",
                publish_status="waiting",
                publish_reason=None,
                binding_id=None,
                binding_status="display_only",
                **_plan_fields(_WAITING_PLAN),
            )

    # -- publishing -------------------------------------------------------------------------

    def begin(self) -> Attempt | None:
        """A settle is about to ask the kernel for its model: the attempt its POST must carry.

        The current binding stays queryable meanwhile (an ordinary rebuild does not revoke it); only the outcome does.
        ``None`` when no kernel was adopted.
        """
        with self.lock:
            if self._kernel == 0:
                return None
            self._publish += 1
            self._pending = Attempt(self._activation, self._kernel, self._publish)
            return self._pending

    def accept(self, attempt: Attempt | None, *, partial: bool, plan: PlanState) -> Composite:
        """The server took the model of *attempt* (``None``: a POST with no token, from a tool and not a settle).

        A complete model of the current attempt gets a ``pending`` binding (a resend of the same attempt keeps the
        binding and whether it was confirmed, unless that binding was revoked meanwhile: then it is a new binding); a
        partial model or a model nobody asked for is display only.  The caller
        holds :attr:`lock` and has checked :meth:`is_current`.
        """
        with self.lock:
            if attempt is None:
                return self._commit(
                    model_source="external",
                    publish_status="partial" if partial else "complete",
                    publish_reason=None,
                    binding_id=None,
                    binding_status="display_only",
                    **_plan_fields(_WAITING_PLAN),
                )
            resend = self._accepted == attempt
            self._accepted = attempt
            if partial:
                return self._commit(
                    model_source="kernel",
                    model_publish_id=attempt.publish_id,
                    publish_status="partial",
                    publish_reason="a cell failed: the model before it is shown",
                    binding_id=None,
                    binding_status="display_only",
                    **_plan_fields(_WAITING_PLAN),
                )
            # A resend of the attempt whose binding still stands keeps it.  Anything else (a new attempt, a resend after
            # the binding was revoked) is a new binding with an id never given out before.
            kept = resend and self._current.bound and self._current.model_publish_id == attempt.publish_id
            if kept:
                binding_id = self._current.binding_id
            else:
                self._bindings += 1
                binding_id = f"{self._current.server_instance_id}:{attempt.token}:{self._bindings}"
            return self._commit(
                model_source="kernel",
                model_publish_id=attempt.publish_id,
                publish_status="complete",
                publish_reason=None,
                binding_id=binding_id,
                binding_status=self._current.binding_status if kept else "pending",
                **_plan_fields(plan),
            )

    def confirm_binding(self, binding_id: str) -> Composite | None:
        """The binding *binding_id* was confirmed queryable: it becomes ``ready``.

        ``None`` (nothing changes) unless it is the current binding and still ``pending``: a confirmation of an older
        attempt, kernel, activation or server instance, or one that arrives after the binding was revoked, is dropped.
        """
        with self.lock:
            current = self._current
            if current.binding_id != binding_id or current.binding_status != "pending" or not current.bound:
                return None
            return self._commit(binding_status="ready")

    def revoke_binding(self, binding_id: str, reason: str) -> Composite | None:
        """The binding *binding_id* cannot be queried after all: the model stays on screen, display only.

        ``None`` unless it is the current binding (pending or ready).
        """
        with self.lock:
            current = self._current
            if current.binding_id != binding_id or not current.bound:
                return None
            return self._commit(
                publish_reason=reason,
                binding_id=None,
                binding_status="display_only",
                **_plan_fields(_WAITING_PLAN),
            )

    def finish(self, attempt: Attempt | None, status: PublishStatus, reason: str | None) -> Composite | None:
        """The settle of *attempt* ended without the server taking its model (or without knowing whether it did).

        ``None`` when the attempt is no longer the latest one (an older settle reporting late changes nothing), or when
        the server did take its model: the server's own record decides, not what the kernel reported.  Otherwise the
        binding is revoked (the picture stays as a background) and the plan waits.
        """
        with self.lock:
            if attempt is None or not self.is_current(attempt) or self._accepted == attempt:
                return None
            current = self._current
            return self._commit(
                model_publish_id=attempt.publish_id,
                publish_status=status,
                publish_reason=reason,
                binding_id=None,
                binding_status="display_only" if current.model_source != "none" else "none",
                **_plan_fields(_WAITING_PLAN),
            )

    def set_plan(self, binding_id: str | None, plan: PlanState) -> Composite | None:
        """The plan file changed: publish its new state for the model it was checked against.

        ``None`` when the model changed meanwhile (the new model's own publish checks the plan again) or when the plan
        state is the same.
        """
        with self.lock:
            current = self._current
            if not current.bound or current.binding_id != binding_id:
                return None
            if (current.plan_status, current.plan_revision, current.plan_error) == (plan.status, plan.revision, plan.error):
                return None
            return self._commit(**_plan_fields(plan))


def _plan_fields(plan: PlanState) -> dict[str, Any]:
    return {
        "plan_status": plan.status,
        "plan_revision": plan.revision,
        "plan": plan.plan,
        "plan_error": plan.error,
    }
