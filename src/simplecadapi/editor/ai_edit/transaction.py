"""Durable, fail-closed history for an explicitly selected local test fixture.

The editor authorizes a preview and supplies the independent, isolated recheck.
No notebook is imported here. The journal is durable before the first rename.
"""
from __future__ import annotations

from contextlib import contextmanager, ExitStack
import json
import msvcrt
import os
from pathlib import Path
import re
import shutil
import sqlite3
import threading
import time
import uuid

if __package__:
    from . import transaction_files as fs
else:
    import transaction_files as fs

HistoryError = fs.HistoryError
require = fs.require


class RecoveryBlocked(HistoryError):
    """No clean rollback or publication can be asserted. Keep the editor read-only."""


class HistoryBusy(HistoryError):
    """A live process owns the project. This is not evidence of a damaged journal."""


class CommitSignal(threading.Event):
    """One job, one decision. Cancellation wins until the database commit is claimed."""

    def __init__(self):
        super().__init__()
        self._decision = threading.Lock()
        self._committing = False

    def try_cancel(self):
        with self._decision:
            if self._committing:
                return False
            super().set()
            return True

    def set(self):
        self.try_cancel()

    @contextmanager
    def send_window(self):
        """Serialize one local stdin handoff against cancellation, without claiming a commit."""
        with self._decision:
            yield not (self._committing or self.is_set())

    def begin_commit(self):
        with self._decision:
            _cancel(self)
            require(not self._committing, "此任务已进入提交阶段")
            self._committing = True


def _json(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))


def _digest(obj):
    return fs.digest(_json(obj).encode("utf8"))


def _manifest(items):
    return {name: item["sha"] for name, item in items.items()}


def _head(state):
    current = state["versions"][state["current"]]
    return {"versionId": current["versionId"], "headGeneration": state["generation"],
            "manifestDigest": current["manifestDigest"]}


def _node(index, parent, restored, manifest, context, metadata):
    return {"versionId": f"V{index}", "parentVersionId": parent, "restoredFrom": restored,
            "manifest": manifest, "manifestDigest": _digest([manifest, context]),
            "metadata": metadata, "createdNs": time.time_ns()}


def _save(db, state):
    with db:
        db.execute("REPLACE INTO journal(id, body) VALUES(1, ?)", (_json(state),))


def _blob(db, hash_):
    row = db.execute("SELECT data FROM blobs WHERE digest=?", (hash_,)).fetchone()
    require(row is not None and fs.digest(row[0]) == hash_, "快照缺失或摘要异常")
    return row[0]


def _save_blobs(db, files):
    for data in files.values():
        hash_ = fs.digest(data)
        db.execute("INSERT OR IGNORE INTO blobs VALUES (?, ?)", (hash_, data))
        require(_blob(db, hash_) == data, "快照写入校验失败")


def _cancel(cancel):
    require(not (cancel and cancel.is_set()), "操作已取消")


class History:
    @staticmethod
    def diagnose(root: Path, store: Path, files: list[str], *, context: dict):
        """Inspect only. Never instantiate History or repair a database on this path."""
        if __package__:
            from .transaction_diagnostics import diagnose
        else:
            from transaction_diagnostics import diagnose
        return diagnose(root, store, files, context=context, fs=fs, digest=_digest)

    def __init__(self, root: Path, store: Path, files: list[str], *, context: dict):
        self.root = Path(root).absolute()
        self.store = Path(store).absolute()
        self.names = sorted(files)
        fs.check_names(self.names)
        self.context = json.loads(_json(context))
        self.root_id = fs.check_directory(self.root)
        require(not self.store.is_relative_to(self.root) and not self.root.is_relative_to(self.store)
                and self.store.drive == self.root.drive, "历史库须在同盘独立目录")
        if not self.store.exists():
            fs.check_directory(self.store.parent)
            self.store.mkdir(exist_ok=True)
        self.store_id = fs.check_directory(self.store)
        self.database = self.store / "versions.sqlite3"
        with self._locked() as (db, state):
            if state.get("pending") is not None and not state["blocked"]:
                self._rollback(db, state)

    def recover(self):
        """Explicitly retry an interrupted rollback after the conflict has been resolved."""
        with self._locked() as (db, state):
            if state["pending"] is not None:
                self._rollback(db, state)
            self._current(state)
            return _head(state)

    @contextmanager
    def _locked(self):
        with ExitStack() as stack:
            stack.enter_context(fs.pin(self.root, self.root_id))
            stack.enter_context(fs.pin(self.store, self.store_id))
            lockpath = self.store / "write.lock"
            if os.path.lexists(lockpath):
                fs.inspect(lockpath)
            try:
                lock = stack.enter_context(lockpath.open("x+b"))
                created = True
            except FileExistsError:
                lock = stack.enter_context(lockpath.open("r+b"))
                created = False
            require(fs.inspect(lockpath) == fs.identity(os.fstat(lock.fileno())), "锁文件已变化")
            lock.seek(0)
            # Coalesce brief read/read collisions. A slow verification remains
            # exclusive and a contender gets a transient busy error, not recovery.
            for attempt in range(11):
                try:
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                    break
                except PermissionError as exc:
                    if attempt==10:
                        raise HistoryBusy("其他事务正在写入，请稍后刷新") from exc
                    time.sleep(.01)
            existing = os.path.lexists(self.database)
            require(existing or created, "历史库缺失，已冻结写入")
            if existing:
                fs.inspect(self.database, source=False)
            for suffix in ("-journal", "-shm", "-wal"):
                sidecar = self.store / (self.database.name + suffix)
                if os.path.lexists(sidecar):
                    fs.inspect(sidecar, source=False)
            db = sqlite3.connect(self.database)
            stack.callback(db.close)
            db.execute("PRAGMA trusted_schema=OFF")
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 64 << 20)
            db.execute("PRAGMA synchronous=FULL")
            db.execute("CREATE TABLE IF NOT EXISTS journal(id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS blobs(digest TEXT PRIMARY KEY, data BLOB NOT NULL)")
            row = db.execute("SELECT body FROM journal WHERE id=1").fetchone()
            if row is None:
                require(not existing, "历史索引缺失，已冻结写入")
                files, items = self._snapshot()
                _save_blobs(db, files)
                state = {"schema": 1, "context": self.context, "root": self.root_id, "items": items,
                         "versions": {"V0": _node(0, None, None, _manifest(items), self.context, {})},
                         "current": "V0", "generation": 0, "redo": [], "pending": None,
                         "events": [], "results": {}, "blocked": False}
                _save(db, state)
            else:
                state = json.loads(row[0])
                require(state["schema"] == 1 and state["root"] == self.root_id and
                        sorted(state["items"]) == self.names, "工作区或声明依赖已变化")
            yield db, state

    def _snapshot(self):
        fs.exact_names(self.root, self.names)
        files, items = {}, {}
        for name in self.names:
            files[name], items[name] = fs.read_file(self.root / name)
        return files, items

    def _current(self, state):
        if state["blocked"] or state["pending"]:
            raise RecoveryBlocked("写入已冻结，请核查恢复记录")
        require(self.context == state["context"], "软件环境或参数已变化")
        files, items = self._snapshot()
        require(items == state["items"], "检测到外部编辑或文件替换，已停止写入")
        return files

    def head(self):
        with self._locked() as (_, state):
            self._current(state)
            return _head(state)

    @staticmethod
    def _version(db, state, version):
        require(version in state["versions"], "历史版本不存在")
        node = state["versions"][version]
        require(node["manifestDigest"] == _digest([node["manifest"], state["context"]]),
                "历史版本摘要不符")
        return {name: _blob(db, hash_) for name, hash_ in node["manifest"].items()}

    def read(self, version_id=None):
        with self._locked() as (db, state):
            if version_id is None:
                self._current(state)
            return self._version(db, state, version_id if version_id is not None else state["current"])

    def versions(self):
        with self._locked() as (_, state):
            return sorted(state["versions"].values(), key=lambda node: int(node["versionId"][1:]))

    def events(self):
        with self._locked() as (_, state):
            return state["events"]

    def catalogue(self, expected):
        """Take one consistent snapshot, including pointer moves and their task ids."""
        with self._locked() as (_, state):
            self._current(state)
            require(_head(state) == expected, "另一个编辑器已更新，请重新打开样件")
            current = state["versions"][state["current"]]
            versions = sorted(state["versions"].values(), key=lambda n: int(n["versionId"][1:]))
            moves = {r["client"]["id"]: r["head"] for r in state["results"].values()
                     if r.get("client")}
            return (versions, current["parentVersionId"], state["redo"][-1] if state["redo"] else None, moves)

    @contextmanager
    def edit_drafts(self, expected):
        with self._locked() as (_, state):
            self._current(state)
            require(_head(state) == expected, "另一个编辑器已更新，请重新打开样件")
            yield

    @contextmanager
    def board_lock(self, expected, *, save=False):
        with self._locked() as (db, state):
            self._current(state)
            if _head(state) != expected:
                from .studio import Conflict
                raise Conflict("清单基线已过期")
            yield state
            if save:
                _save(db, state)

    def lookup_request(self, key, *, reserve=None):
        """Page-scoped hashes only. A reservation can never authorize a write or a retry."""
        require(re.fullmatch("[a-f0-9]{64}", key), "请求标识无效")
        with self._locked() as (db, state):
            prior = state["results"].get(key)
            if prior:
                client = prior.get("client")
                require(client is not None and prior["head"]["versionId"] in state["versions"],
                        "请求缺少可核查的登记记录")
                return {**client, "version": prior["head"]}
            previous = state.get("reservations", {}).get(key)
            if previous or reserve is None:
                return previous
            self._current(state)
            state.setdefault("reservations", {})[key] = reserve
            _save(db, state)
            return None

    def _step(self, phase, tx):
        """Tests override this observation point. No production fault switch."""

    def _checkpoint(self, db, state, phase):
        tx = state["pending"]
        tx["phase"] = phase
        tx["steps"].append({"phase": phase, "timeNs": time.time_ns()})
        _save(db, state)
        self._step(phase, tx)

    def _valid_pending(self, db, state):
        """Treat a persisted journal as untrusted, including every path component."""
        tx = state["pending"]
        try:
            if not re.fullmatch(r"[0-9a-f]{32}", tx["id"]) or tx["expected"] != _head(state):
                return False
            if not re.fullmatch(r"[0-9a-f]{64}", tx["request"]):
                return False
            before, after = tx["before"], tx["after"]
            if before != state["items"] or sorted(before) != self.names or sorted(after) != self.names:
                return False
            for record in (before, after):
                for item in record.values():
                    if (set(item) != {"id", "sha"}
                            or not re.fullmatch(r"[0-9a-f]{1,32}\.[0-9a-f]{1,32}", item["id"])
                            or not re.fullmatch(r"[0-9a-f]{64}", item["sha"])):
                        return False
                    _blob(db, item["sha"])
            current = state["versions"][state["current"]]
            if _manifest(before) != current["manifest"] or _digest(
                    [_manifest(before), state["context"]]) != current["manifestDigest"]:
                return False
            changed = [name for name in self.names if before[name] != after[name]]
            if tx["changed"] != changed or any(before[n]["sha"] == after[n]["sha"] for n in changed):
                return False
            allowed = [("prepared", None)]
            for index, name in enumerate(changed):
                allowed.extend([("moving", name), ("moved", name), ("first" if not index else "next", name)])
            allowed.append(("replaced", changed[-1] if changed else None))
            phases = [s["phase"] for s in tx["steps"]]
            return (0 < len(phases) <= len(allowed)
                    and phases == [s[0] for s in allowed[:len(phases)]]
                    and (tx["phase"], tx.get("file")) == allowed[len(phases) - 1])
        except (KeyError, TypeError, ValueError, HistoryError, AttributeError):
            return False

    def _rollback(self, db, state):
        if not self._valid_pending(db, state):
            state["blocked"] = True
            state["events"].append({"outcome": "blocked", "conflicts": ["corrupt_journal"]})
            _save(db, state)
            return
        tx = state["pending"]
        blockers = []
        for name in reversed(tx["changed"]):
            target = self.root / name
            before, after = tx["before"][name], tx["after"][name]
            backup = self.store / (tx["id"] + "-old-" + name)
            discard = self.store / (tx["id"] + "-rejected-" + name)
            try:
                if os.path.lexists(target):
                    current = fs.read_file(target)[1]
                    if current == before:
                        continue
                    require(current == after, "外部改动")
                    require(fs.read_file(backup)[1] == before, "备份异常")
                    fs.move_checked(target, discard, after)
                else:
                    require((tx["phase"] in ("moving", "moved") and tx["file"] == name) or
                            (discard.exists() and fs.read_file(discard)[1] == after), "外部删除")
                fs.move_checked(backup, target, before)
            except (HistoryError, OSError):
                blockers.append(name)
        try:
            require(self._snapshot()[1] == tx["before"], "恢复清单不一致")
        except (HistoryError, OSError):
            if not blockers:
                blockers.append("manifest")
        state["blocked"] = bool(blockers)
        state["events"].append({**tx, "outcome": "blocked" if blockers else "rolled_back",
                                "conflicts": blockers})
        if not blockers:
            state["pending"] = None
        _save(db, state)

    def _prepare(self, db, state, changed, target, key, request):
        total = sum(len(target[n]) for n in changed)
        require(shutil.disk_usage(self.store).free >= total * 3 + (1 << 20), "历史库空间不足")
        tx = {"id": uuid.uuid4().hex, "expected": _head(state), "key": key, "request": request,
              "changed": changed, "before": state["items"], "after": dict(state["items"]), "steps": []}
        _save_blobs(db, target)
        for name in changed:
            stage = self.store / (tx["id"] + "-new-" + name)
            tx["after"][name] = fs.stage(stage, target[name])
        state["pending"] = tx
        self._checkpoint(db, state, "prepared")
        return tx

    def _replace(self, db, state, tx, cancel):
        for index, name in enumerate(tx["changed"]):
            _cancel(cancel)
            target = self.root / name
            backup = self.store / (tx["id"] + "-old-" + name)
            staged = self.store / (tx["id"] + "-new-" + name)
            tx["file"] = name
            self._checkpoint(db, state, "moving")
            fs.move_checked(target, backup, tx["before"][name])
            self._checkpoint(db, state, "moved")
            fs.move_checked(staged, target, tx["after"][name])
            self._checkpoint(db, state, "first" if not index else "next")
        self._checkpoint(db, state, "replaced")

    def _register(self, db, state, tx, mode, metadata, restore, destination, cancel=None):
        previous = state["current"]
        if mode == "undo":
            state["redo"].append(previous)
        elif mode == "redo":
            state["redo"].pop()
        else:
            node = _node(len(state["versions"]), previous, restore, _manifest(tx["after"]),
                         self.context, metadata)
            destination = node["versionId"]
            if "batch" in metadata:
                from .batch_store import archive
                archive(state, metadata["batch"], destination)
            if metadata.get("immediate", {}).get("queued"):
                from .batch_store import archive_single
                archive_single(state, metadata["immediate"], destination)
            if restore:
                from .version_notes import copy_snapshot
                copy_snapshot(state,restore,destination)
            state["versions"][destination] = node
            state["redo"] = []
        state["generation"] += 1
        state.update(current=destination, items=tx["after"], pending=None)
        result = _head(state)
        state["results"][tx["key"]] = {"request": tx["request"], "head": result}
        if tx.get("client"):
            state["results"][tx["key"]]["client"] = tx["client"]
        state["events"].append({**tx, "outcome": "committed", "action": mode, "result": result})
        # Stage the SQL first. Existing files stay pinned. Recheck directory membership
        # after serialization and settle the cancellation race just before COMMIT.
        with db:
            db.execute("REPLACE INTO journal(id, body) VALUES(1, ?)", (_json(state),))
            fs.exact_names(self.root, self.names)
            if isinstance(cancel, CommitSignal):
                cancel.begin_commit()
            else:
                _cancel(cancel)
        self._step("committed", tx)
        fs.exact_names(self.root, self.names)
        return result

    def _reconcile_failure(self, db, key, request):
        """Do not translate rollback conflicts or uncertain commits into cancellation."""
        try:
            db.rollback()
            saved = json.loads(db.execute("SELECT body FROM journal WHERE id=1").fetchone()[0])
            prior = saved["results"].get(key)
            if prior:
                require(prior["request"] == request, "事务标识不一致")
                try:
                    self._current(saved)
                except (HistoryError, OSError) as exc:
                    raise RecoveryBlocked("版本已登记，磁盘与版本不符，请只读核查历史") from exc
                return prior["head"]
            if saved["pending"]:
                self._rollback(db, saved)
                if saved["blocked"] or saved["pending"]:
                    raise RecoveryBlocked("回退受阻，磁盘内容尚未还原，请保留现场并核查恢复记录")
        except RecoveryBlocked:
            raise
        except Exception as exc:
            raise RecoveryBlocked("事务结果尚未核实，写入已冻结，请只读核查历史") from exc
        return None

    def apply(self, expected_head, changes, key, verify, *, metadata=None, restored_from=None,
              cancel=None, _mode="apply", client=None, expected_target=None):
        require(isinstance(key, str) and 0 < len(key) <= 256 and callable(verify), "请求或复验无效")
        require(isinstance(changes, dict) and set(changes) <= set(self.names)
                and all(type(v) is bytes and len(v) <= fs.MAX_FILE for v in changes.values()),
                "写入超出批准的文件清单")
        changes = dict(changes)
        metadata = json.loads(_json(metadata or {}))
        identity = [expected_head, {k: fs.digest(v) for k, v in changes.items()},
                    metadata, restored_from, _mode, self.context]
        if client is not None:
            identity.extend((client, expected_target))
        request = _digest(identity)
        with self._locked() as (db, state):
            prior = state["results"].get(key)
            if prior:
                require(prior["request"] == request, "重复请求的内容不同")
                return prior["head"]
            require(key not in state.get("reservations", {}), "请求已撤回或键已用于其他请求")
            _cancel(cancel)
            files = self._current(state)
            require(_head(state) == expected_head, "历史头已变化，须重新预览")
            require(files == self._version(db, state, state["current"]), "当前版本快照不一致")
            destination = None
            if _mode == "undo":
                destination = state["versions"][state["current"]]["parentVersionId"]
            elif _mode == "redo":
                require(state["redo"], "没有可重做的版本")
                destination = state["redo"][-1]
            if _mode in ("undo", "redo"):
                if expected_target is not None:
                    require(destination == expected_target, "待恢复版本已变化")
                target = self._version(db, state, destination)
            else:
                require(_mode == "apply", "未知操作")
                target = {**files, **changes}
                if restored_from is not None:
                    require(target == self._version(db, state, restored_from), "历史恢复内容不符")
            if "batch" in metadata:
                from .batch_store import check_state
                batch = metadata["batch"]
                require(_mode == "apply" and restored_from is None and batch["head"] == expected_head
                        and len(changes) == 1, "批次范围或基线无效")
                check_state(state, batch, writing=True)
            if metadata.get("immediate", {}).get("queued"):
                from .batch_store import check_single
                entry = check_single(state, metadata["immediate"])
                require(_mode == "apply" and restored_from is None and "batch" not in metadata
                        and entry["head"] == expected_head and len(changes) == 1,
                        "单项范围或基线无效")
            changed = [name for name in self.names if files[name] != target[name]]
            require(changed or restored_from is not None or destination, "无有效变更")
            try:
                tx = self._prepare(db, state, changed, target, key, request)
                if client is not None:
                    tx["client"] = client
                self._replace(db, state, tx, cancel)
                _cancel(cancel)
                restored, items = self._snapshot()
                require(restored == target and items == tx["after"], "写入后清单不一致")
                require(verify(dict(restored)) is True, "隔离复验未通过")
                with ExitStack() as pins:
                    fs.exact_names(self.root, self.names)
                    for name in self.names:
                        _, _, item = pins.enter_context(fs.guarded(self.root / name))
                        require(item == tx["after"][name], "复验期间文件发生变化")
                    _cancel(cancel)
                    return self._register(db, state, tx, _mode, metadata, restored_from, destination, cancel)
            except Exception:
                committed = self._reconcile_failure(db, key, request)
                if committed is not None:
                    return committed
                raise

    def undo(self, expected_head, key, verify, **kw):
        return self.apply(expected_head, {}, key, verify, _mode="undo", **kw)

    def redo(self, expected_head, key, verify, **kw):
        return self.apply(expected_head, {}, key, verify, _mode="redo", **kw)
