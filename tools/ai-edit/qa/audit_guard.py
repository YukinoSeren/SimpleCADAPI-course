"""Offline boundary audit. No socket, endpoint launch, project, provider, confirmation or CAD worker."""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path
import threading
import time
from types import SimpleNamespace as NS
from unittest.mock import patch

from simplecadapi.editor.server import create_app
from simplecadapi.editor.ai_edit import service, studio, tasks, pipeline
from simplecadapi.editor.ai_edit.contract import digest

W = Path(__file__).resolve().parents[1]
AI = W / "src-course/src/simplecadapi/editor/ai_edit"
assert Path(service.__file__).resolve().parent == AI
USER, OTHER, KEY, PREVIEW = ("a"*32, "b"*32, "c"*32, "d"*32)
HEAD = {"versionId": "V1", "headGeneration": 1, "manifestDigest": "m"}
CHECKS = []


def record(name, expected, actual):
    CHECKS.append(dict(name=name, expected=expected, actual=actual, passed=actual == expected))


def must_not_run(*args, **kw):
    raise AssertionError("Unexpected real action or boundary call")


def scene():
    # Never use OfflineEditor.__init__: it opens a real workspace.
    s = object.__new__(service.OfflineEditor)
    studio.Studio.__init__(s, NS(port=12345))
    s.head = dict(HEAD)
    s.initial = {'dimensions':{}}
    s.binding = NS(binding_id="regular")
    s.official = NS(revision={"model_revision":"r"})
    s.queue = threading.Lock()
    s.history = NS(head=lambda: dict(HEAD), versions=lambda: [
        dict(versionId="V1", parentVersionId="V0", restoredFrom=None,
             metadata={"request": "synthetic marker"})], apply=must_not_run,
        read=lambda version: {"example.py": b"historical bytes"})
    s.entry = "example.py"
    s.add_pair = must_not_run
    s.actions = {}
    s.retracted = set()
    j = object.__new__(tasks.Job)
    j.id = "e"*32
    j.service, j.owner = s, USER
    j.preview, j.result, j.receipt = PREVIEW, None, None
    j.message = "test"
    j.binding, j.head, j.stop = s.binding, dict(HEAD), tasks.CommitSignal()
    j.review = {"proof": {"head":dict(HEAD), "taskId":j.id, "taskRevision":1}}
    import tempfile
    j._scratch = tempfile.TemporaryDirectory(prefix="audit-guard-", dir=W/"fixtures")
    j.folder = Path(j._scratch.name)
    j.folder_identity = tasks.fs.check_directory(j.folder)
    j.audit = {"events": []}
    j.files = {"example.py": b"current bytes"}
    j.request = {"intent":{}, "pick":{}}
    j.base = NS(packet={})
    j.live = {}
    j.restore = None
    j.status = "ready"
    s.jobs = {j.id:j}
    pair = dict(base=s.binding.binding_id, owner=USER, expires=time.monotonic()+60, job=j,
                sides={"B": (NS(digest="test-scene",parameters={"values":{},"overrides":{},"saved":{}}), NS(binding_id="test-b"), {})}, loaded={"A","B"},
                nonce="synthetic", review=j.review)
    s.pairs = {PREVIEW:pair}
    return s, j, pair
