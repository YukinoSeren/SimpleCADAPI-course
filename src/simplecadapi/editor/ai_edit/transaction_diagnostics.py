"""Read-only, non-executing inspection of an existing disposable history."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3


_VERSION = re.compile(r"V(?:0|[1-9][0-9]{0,8})")
_SHA = re.compile(r"[a-f0-9]{64}")


def _valid(pattern, value):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def _version_row(db, key, node, context, names, fs, digest):
    """Return only trusted identifiers and local status, never paths, text or source."""
    issues = []
    row = dict(versionId=key, parentVersionId=None, restoredFrom=None, metadata={},
               available=False, issues=issues)
    if not isinstance(node, dict) or node.get("versionId") != key:
        issues.append("版本索引异常")
        return row
    for field in ("parentVersionId", "restoredFrom"):
        ref = node.get(field)
        if ref is not None and not _valid(_VERSION, ref):
            issues.append("版本关系异常")
        else:
            row[field] = ref
    manifest = node.get("manifest")
    if (not isinstance(manifest, dict) or sorted(manifest) != names
            or node.get("manifestDigest") != digest([manifest, context])):
        issues.append("版本清单不完整或摘要不符")
        return row
    for sha in manifest.values():
        if not _valid(_SHA, sha):
            issues.append("快照标识无效")
            break
        blob = db.execute("SELECT data FROM blobs WHERE digest=? AND length(data)<=?",
                          (sha, fs.MAX_FILE)).fetchone()
        if not blob or not isinstance(blob[0], bytes) or fs.digest(blob[0]) != sha:
            issues.append("快照缺失或摘要异常")
            break
    row["available"] = not issues
    return row


def _inspect(db, root, root_id, names, context, report, fs, digest):
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA query_only=ON")
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 64 << 20)
    record = db.execute("SELECT body FROM journal WHERE id=1").fetchone()
    fs.require(record is not None, "历史索引缺失")
    state = json.loads(record[0])
    fs.require(state["schema"] == 1 and state["root"] == root_id, "工作区身份或版本库格式不符")
    versions = state["versions"]
    fs.require(isinstance(versions, dict) and 0 < len(versions) <= 10000, "历史版本索引无效")
    issues = report["issues"]
    if context != state["context"]:
        issues.append("软件环境、参数或样件信息不一致")
    if state.get("blocked", True) or state.get("pending"):
        issues.append("存在待核查的写入或回退记录")
    for key, node in versions.items():
        if not _valid(_VERSION, key):
            issues.append("存在无效版本编号")
            continue
        row = _version_row(db, key, node, state["context"], names, fs, digest)
        report["versions"].append(row)
        if not row["available"]:
            issues.append(key + " 的历史记录不完整")
    report["versions"].sort(key=lambda row: int(row["versionId"][1:]))
    current = state["current"]
    node = versions.get(current)
    if (_valid(_VERSION, current) and isinstance(node, dict)
            and node.get("versionId") == current and _valid(_SHA, node.get("manifestDigest"))
            and type(state["generation"]) is int and 0 <= state["generation"] < 2**53):
        report["head"] = dict(versionId=current, headGeneration=state["generation"],
                              manifestDigest=node["manifestDigest"])
    else:
        issues.append("历史头异常")
    try:
        fs.exact_names(root, names)
        disk = {name: fs.read_file(root / name)[1] for name in names}
        if (disk != state["items"] or not isinstance(node, dict)
                or {name: x["sha"] for name, x in disk.items()} != node.get("manifest")):
            issues.append("磁盘内容或文件身份与当前版本不一致")
    except (OSError, fs.HistoryError):
        issues.append("当前工作区存在缺失、额外或不可读取的文件")


def diagnose(root, store, files, *, context, fs, digest):
    """A pinned database without sidecars permits an immutable SQLite read only."""
    result = dict(readOnly=True, head=None, versions=[], issues=[], recoveryRequired=True)
    try:
        root, store = Path(root).absolute(), Path(store).absolute()
        names = sorted(files)
        fs.check_names(names)
        fs.require(root.parent == store.parent and root != store, "历史库不是工作区的独立同级目录")
        root_id, store_id = fs.check_directory(root), fs.check_directory(store)
        database = store / "versions.sqlite3"
        with fs.pin(root, root_id), fs.pin(store, store_id), fs.pin_readonly_file(database):
            if any(os.path.lexists(str(database) + suffix) for suffix in ("-journal", "-wal", "-shm")):
                result["issues"].append("版本库存在日志，请等待事务结束或先核查恢复记录")
                return result
            uri = database.as_uri() + "?mode=ro&immutable=1"
            with closing(sqlite3.connect(uri, uri=True, timeout=0)) as db:
                _inspect(db, root, root_id, names, context, result, fs, digest)
        result["recoveryRequired"] = bool(result["issues"])
    except fs.HistoryError as exc:
        result["issues"].append(str(exc))
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, RecursionError, OverflowError):
        result["issues"].append("历史库缺失、正在使用或格式异常，未尝试写入")
    return result
