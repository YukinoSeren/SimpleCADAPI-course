"""Windows-only transaction tests. Run directly with Python -BSI. No notebook execution."""
from contextlib import closing, ExitStack
import hashlib
import importlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import sys
import tempfile
import threading
from types import ModuleType
import unittest
from unittest.mock import patch


TEST_ROOT = Path(__file__).resolve().parents[1]
CODE = Path("src-course/src/simplecadapi/editor/ai_edit")
BEFORE = {"member.py": b"# original\n"}
AFTER = {"member.py": b"# changed\n"}
CONTEXT = {"entry": "member.py", "seed": {"member.py": hashlib.sha256(BEFORE["member.py"]).hexdigest()}}


def setUpModule():
    """Use an independent temporary tree without changing the production fixture boundary."""
    if os.name != "nt":
        raise unittest.SkipTest("Windows file handles required")
    global run, tx, fs
    temp = tempfile.TemporaryDirectory(prefix="sca-tx-regression-")
    unittest.addModuleCleanup(temp.cleanup)
    run = Path(temp.name).resolve()
    (run / CODE).mkdir(parents=True)
    (run / "fixtures").mkdir()
    for path in (TEST_ROOT / CODE).glob("transaction*.py"):
        shutil.copyfile(path, run / CODE / path.name)
    package = ModuleType("_sca_test_history_" + run.name.replace("-", "_"))
    package.__path__ = [str(run / CODE)]
    sys.modules[package.__name__] = package
    unittest.addModuleCleanup(sys.modules.pop, package.__name__, None)
    for name in ("transaction", "transaction_files", "transaction_diagnostics"):
        unittest.addModuleCleanup(sys.modules.pop, package.__name__ + "." + name, None)
    tx = importlib.import_module(package.__name__ + ".transaction")
    fs = tx.fs
    if fs.FIXTURES != run / "fixtures":
        raise RuntimeError("wrong transaction module")


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        fixture = tempfile.TemporaryDirectory(dir=run / "fixtures", prefix="case-")
        self.addCleanup(fixture.cleanup)
        self.root = Path(fixture.name) / "model"
        self.store = self.root.with_name("history")
        self.root.mkdir()
        self.file = self.root / "member.py"
        self.file.write_bytes(BEFORE["member.py"])
        self.h = self.open()
        self.v0 = self.h.head()

    def open(self, cls=None):
        return (cls or tx.History)(self.root, self.store, list(BEFORE), context=CONTEXT)

    def inspect(self):
        def inventory():
            return {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.store.iterdir() if p.is_file()}
        before = inventory()
        result = tx.History.diagnose(self.root, self.store, list(BEFORE), context=CONTEXT)
        self.assertEqual(before, inventory())
        self.assertTrue(result["readOnly"])
        return result

    def test_held_reader_cancel_is_blocked_then_explicitly_recoverable(self):
        cancel = threading.Event()
        with ExitStack() as locks:
            def verify(files):
                self.assertEqual(files, AFTER)
                locks.enter_context(fs.guarded(self.file))
                cancel.set()
                return True

            with self.assertRaises(tx.RecoveryBlocked):
                self.h.apply(self.v0, AFTER, "held", verify, cancel=cancel)
        self.assertEqual(self.file.read_bytes(), AFTER["member.py"])
        reopened = self.open()
        with self.assertRaises(tx.RecoveryBlocked):
            reopened.head()
        result = self.inspect()
        self.assertTrue(result["recoveryRequired"])
        self.assertEqual(result["head"], self.v0)
        self.assertTrue(result["versions"][0]["available"])
        self.assertEqual(reopened.recover(), self.v0)
        self.assertEqual(reopened.read(), BEFORE)
        self.assertEqual(self.file.read_bytes(), BEFORE["member.py"])
        self.assertFalse(self.inspect()["recoveryRequired"])

    def test_cancel_wins_at_registration_entry(self):
        for cancel in (threading.Event(), tx.CommitSignal()):
            class Interleave(tx.History):
                def _register(inner, *args, **kwargs):
                    thread = threading.Thread(target=cancel.set)
                    thread.start()
                    thread.join(timeout=3)
                    self.assertFalse(thread.is_alive())
                    return super()._register(*args, **kwargs)
            h = self.open(Interleave)
            with self.assertRaisesRegex(tx.HistoryError, "取消"):
                h.apply(self.v0, AFTER, "cancel", lambda files: files == AFTER, cancel=cancel)
            self.assertEqual(h.head(), self.v0)
            self.assertEqual(h.read(), BEFORE)
            self.assertEqual(h.events()[-1]["outcome"], "rolled_back")

    def test_commit_wins_over_late_cancel(self):
        signal = tx.CommitSignal()
        decisions = []
        class Interleave(tx.History):
            def _step(inner, phase, transaction):
                if phase == "committed":
                    decisions.append(signal.try_cancel())
        h = self.open(Interleave)
        head = h.apply(self.v0, AFTER, "commit", lambda files: files == AFTER, cancel=signal)
        self.assertEqual(decisions, [False])
        self.assertFalse(signal.is_set())
        self.assertEqual(head["versionId"], "V1")
        self.assertEqual(self.open().head(), head)

    def test_cancel_after_sql_staging_before_commit_claim(self):
        class Signal(tx.CommitSignal):
            def begin_commit(inner):
                self.assertTrue(inner.try_cancel())
                return super().begin_commit()
        signal = Signal()
        with self.assertRaisesRegex(tx.HistoryError, "取消"):
            self.h.apply(self.v0, AFTER, "pending", lambda files: files == AFTER, cancel=signal)
        self.assertTrue(signal.wait(0))
        self.assertEqual(self.h.head(), self.v0)
        self.assertEqual(len(self.h.versions()), 1)
        self.assertEqual(self.file.read_bytes(), BEFORE["member.py"])

    def test_rollback_io_failure_requires_reconciliation(self):
        with patch.object(self.h, "_rollback", side_effect=OSError("simulated IO failure")):
            with self.assertRaises(tx.RecoveryBlocked):
                self.h.apply(self.v0, AFTER, "iofault", lambda _: False)
        self.assertTrue(self.inspect()["recoveryRequired"])
        self.assertEqual(self.open().head(), self.v0)
        self.assertEqual(self.file.read_bytes(), BEFORE["member.py"])

    def test_lost_response_after_commit_returns_existing_receipt(self):
        class Interrupted(tx.History):
            def _step(inner, phase, transaction):
                if phase == "committed":
                    raise OSError("simulated lost response")
        h = self.open(Interrupted)
        result = h.apply(self.v0, AFTER, "lost", lambda files: files == AFTER)
        self.assertEqual(result, self.open().head())
        self.assertEqual(h.apply(self.v0, AFTER, "lost", lambda _: False), result)
        self.assertEqual(len(h.versions()), 2)

    def test_late_external_module_blocks_registration(self):
        external = self.root / "late_external.py"
        class Interleave(tx.History):
            def _register(inner, *args, **kwargs):
                external.write_bytes(b"# external\n")
                return super()._register(*args, **kwargs)
        h = self.open(Interleave)
        with self.assertRaises(tx.RecoveryBlocked):
            h.apply(self.v0, AFTER, "external", lambda files: files == AFTER)
        self.assertEqual(self.file.read_bytes(), BEFORE["member.py"])
        self.assertEqual(external.read_bytes(), b"# external\n")
        self.assertEqual(len(h.versions()), 1)
        self.assertTrue(self.inspect()["recoveryRequired"])
        external.rename(self.store.parent / "kept-external.py")
        self.assertEqual(h.recover(), self.v0)

    def test_external_module_after_commit_never_reports_clean_success(self):
        external = self.root / "late_external.py"
        class Interleave(tx.History):
            def _step(inner, phase, transaction):
                if phase == "committed":
                    external.write_bytes(b"# late\n")
        h = self.open(Interleave)
        with self.assertRaises(tx.RecoveryBlocked):
            h.apply(self.v0, AFTER, "late", lambda files: files == AFTER)
        self.assertEqual(self.file.read_bytes(), AFTER["member.py"])
        self.assertEqual(external.read_bytes(), b"# late\n")
        self.assertEqual(len(h.versions()), 2)
        result = self.inspect()
        self.assertTrue(result["recoveryRequired"])
        self.assertEqual(result["head"]["versionId"], "V1")

    def test_missing_old_blob_keeps_current_history_readable(self):
        v1 = self.h.apply(self.v0, AFTER, "ok", lambda files: files == AFTER,
                          metadata={"request": "private synthetic text"})
        with closing(sqlite3.connect(self.h.database)) as db, db:
            db.execute("DELETE FROM blobs WHERE digest=?", (CONTEXT["seed"]["member.py"],))
        result = self.inspect()
        self.assertEqual(result["head"], v1)
        self.assertEqual([v["available"] for v in result["versions"]], [False, True])
        self.assertTrue(result["issues"])
        self.assertNotIn("private", json.dumps(result))
        self.assertEqual(self.h.read(), AFTER)

    def test_missing_source_can_still_inspect_history(self):
        self.file.rename(self.store.parent / "missing.py")
        with self.assertRaises(tx.HistoryError):
            self.h.head()
        result = self.inspect()
        self.assertTrue(result["versions"][0]["available"])
        self.assertTrue(result["recoveryRequired"])
        self.assertEqual(result["head"], self.v0)
        self.assertFalse(self.file.exists())

    def test_other_context_has_diagnostic_only(self):
        result = tx.History.diagnose(self.root, self.store, list(BEFORE), context={"entry": "other.py"})
        self.assertTrue(result["readOnly"] and result["recoveryRequired"])
        self.assertTrue(result["issues"])
        self.assertTrue(result["versions"][0]["available"])
        self.assertEqual(self.h.read(), BEFORE)

    def test_untrusted_version_labels_are_not_returned(self):
        with closing(sqlite3.connect(self.h.database)) as db, db:
            state = json.loads(db.execute("SELECT body FROM journal WHERE id=1").fetchone()[0])
            state["versions"]["V0"]["restoredFrom"] = "private synthetic label"
            state["versions"]["private fake version"] = {}
            db.execute("UPDATE journal SET body=? WHERE id=1", (json.dumps(state),))
        result = self.inspect()
        self.assertTrue(result["issues"])
        self.assertFalse(result["versions"][0]["available"])
        self.assertNotIn("private", json.dumps(result))

    def test_no_database_recreation_or_sidecar_writes(self):
        self.h.database.rename(self.store / "kept.db")
        self.assertTrue(self.inspect()["issues"])
        self.assertFalse(self.h.database.exists())
        (self.store / "kept.db").rename(self.h.database)
        sidecar = self.store / "versions.sqlite3-journal"
        sidecar.write_bytes(b"# inert\n")
        self.assertTrue(self.inspect()["issues"])
        self.assertEqual(sidecar.read_bytes(), b"# inert\n")

    def test_unknown_files_or_saved_parameters_rejected(self):
        (self.root / ".sca-editor").mkdir()
        self.assertEqual(self.h.head(), self.v0)
        params = self.root / "__marimo__/simplecad-native/member.py/member/params.json"
        params.parent.mkdir(parents=True)
        params.write_text('{"schema":1,"values":{"size":9}}', encoding="utf8")
        with self.assertRaises(tx.HistoryError):
            self.h.head()


if __name__ == "__main__":
    unittest.main(verbosity=2)
