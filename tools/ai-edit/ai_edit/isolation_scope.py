"""Restart reconciliation for this mirror's AppContainer, under its runtime lock."""
from contextlib import contextmanager
import ctypes as c
import json
import os
from pathlib import Path
import re
import shutil
import stat
from uuid import uuid4

if __package__:
    from . import isolation_win as win
else:
    import isolation_win as win


class Blob(c.Structure):
    _fields_ = [("size", win.D), ("data", win.P)]


def _dpapi(runtime, data, *, seal):
    # DPAPI integrity and current-user binding; never accept an unsealed path or SID.
    fn = win._bind("crypt32", "CryptProtectData" if seal else "CryptUnprotectData",
                   win.w.BOOL, win.P, win.P, win.P, win.P, win.P, win.D, win.P)
    extra = b"simplecadapi-e5-state-v2\0" + str(runtime).encode()
    source, key = c.create_string_buffer(data), c.create_string_buffer(extra)
    ib = Blob(len(data), c.addressof(source))
    entropy = Blob(len(extra), c.addressof(key))
    out = Blob()
    win.check(fn(win.ref(ib), None, win.ref(entropy), None, None, 1, win.ref(out)))
    try:
        return c.string_at(out.data, out.size)
    finally:
        win.free_local(out.data)


def _identity(path, directory=True):
    s = path.lstat()
    if (path.resolve(strict=True) != path or s.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink == 1)):
        raise OSError("isolation_record_identity")
    return [s.st_dev, s.st_ino, s.st_birthtime_ns]


def _paths(root, nonce):
    if not isinstance(nonce, str) or not re.fullmatch("[0-9a-f]{32}", nonce):
        raise OSError("isolation_record_invalid")
    return [root / (prefix + nonce[:12]) for prefix in ("e5-box-", "e5-probe-")]


def _profile(nonce):
    return "SimpleCADAPI.E5." + nonce


def _birth(proc):
    start = win.L()
    win.check(win.get_times(proc, win.ref(start), win.ref(win.L()), win.ref(win.L()), win.ref(win.L())))
    return start.value


def _ensure_stopped(pid, created):
    if type(pid) is not int or pid <= 0 or type(created) is not int:
        raise OSError("isolation_record_invalid")
    get_process = win.kernel("OpenProcess", win.P, win.D, win.w.BOOL, win.D)
    process = get_process(0x101000, False, pid)
    if not process:
        if c.get_last_error() != 87:  # ERROR_INVALID_PARAMETER when the PID no longer exists.
            win.check(process)
        return
    try:
        if _birth(process) == created and win.wait(process, 0) != 0:
            raise OSError("isolation_owner_active")
    finally:
        win.close(process)


def _check_dirs(paths, identities):
    for path, expected in zip(paths, identities, strict=True):
        try:
            actual = _identity(path)
        except FileNotFoundError:
            continue  # Normal cleanup can itself be interrupted.
        if expected != actual:
            raise OSError("isolation_record_identity")


def _remove_dirs(paths, identities):
    _check_dirs(paths, identities)
    for path in paths:
        if path.exists():
            # Windows rmtree removes links themselves and does not descend into
            # junctions. Roots are regenerated and identity-checked above.
            # Marimo mirrors absolute paths under scratch. Delete via the same
            # extended path syntax used by worker.py, only after checking root.
            shutil.rmtree("\\\\?\\" + str(path))


def reconcile(runtime, journal, stats):
    try:
        _identity(journal, directory=False)
    except FileNotFoundError:
        return
    if not 0 < journal.stat().st_size <= 8192:
        raise OSError("isolation_record_invalid")
    data = json.loads(_dpapi(runtime, journal.read_bytes(), seal=False))
    if data["runtime"] != _identity(runtime) or data["root"] != _identity(runtime.parent):
        raise OSError("isolation_record_identity")
    _ensure_stopped(data["owner"], data["created"])
    paths = _paths(runtime.parent, data["nonce"])
    _check_dirs(paths, data["identities"])
    name = _profile(data["nonce"])
    with win.package(name) as sid:
        win.revoke(runtime, sid)
    hr = win.delete_profile(name)
    if hr & 0xffffffff not in (0, 0x80070002, 0x80070003):
        raise c.WinError(hr)
    _remove_dirs(paths, data["identities"])
    journal.unlink()
    stats["recovered"] = dict(profile=name, owner=data["owner"], profileStatus=hr)


@contextmanager
def session(runtime, stats):
    """Call only with the exclusive runtime lock. Recovery failure stops dispatch."""
    root = runtime.parent
    journal = root / "e5-release-v2.bin"
    reconcile(runtime, journal, stats)
    nonce = uuid4().hex
    paths = _paths(root, nonce)
    for folder in paths:
        folder.mkdir()
    ids = [_identity(path) for path in paths]
    state = dict(root=_identity(root), runtime=_identity(runtime), owner=os.getpid(),
                 created=_birth(win.P(-1)), nonce=nonce, identities=ids)
    encoded = _dpapi(runtime, json.dumps(state).encode(), seal=True)
    # A partial journal is never interpreted as valid and never precedes a grant.
    with journal.open("xb") as file:
        file.write(encoded)
        file.flush()
        os.fsync(file.fileno())
    try:
        with win.box(runtime, stats, _profile(nonce)) as sid:
            yield sid, paths[0], paths[1]
    finally:
        _remove_dirs(paths, ids)
        stats["scratchRemoved"] = True
        if stats.get("deleted") and stats.get("revoked"):
            journal.unlink()
