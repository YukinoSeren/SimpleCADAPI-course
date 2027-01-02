"""Local AppContainer runner. No host execution path, even during recovery."""
from __future__ import annotations

import json
import os
import stat
import math
import time
from contextlib import ExitStack, contextmanager, nullcontext
from dataclasses import asdict, dataclass
from hashlib import sha256
from pathlib import Path

if os.name == "nt":
    import _winapi
    import msvcrt
    if __package__:
        from . import isolation_win as win, isolation_probe as probe, isolation_scope as scope
    else:
        import isolation_win as win, isolation_probe as probe, isolation_scope as scope


class IsolationError(RuntimeError):
    def __init__(self, reason, stats=None):
        super().__init__(reason)
        self.stats = stats or {}


@dataclass(frozen=True)
class Limits:
    cpu: float = 90
    wall: float = 120
    memory: int = 2 << 30
    disk: int = 64 << 20
    files: int = 256
    output: int = 16 << 20


W = Path(__file__).resolve().parents[5]
ROOT = W / "fixtures"
RUNTIME = ROOT / "e5-runtime"
POLICY = "appcontainer-no-capabilities-job-2"
_AUDIT = None


def audit_local():
    """Explicit test-launch option. Never enabled through model or API input."""
    global _AUDIT
    target = W / "evidence/r2iso"
    target.mkdir(parents=True, exist_ok=True)
    if target.resolve(strict=True) != target:
        raise IsolationError("invalid_audit_path")
    _AUDIT = target


@contextmanager
def _single(cancel, timeout):
    """Across editor instances as well as threads. Never race a runtime ACL update."""
    if ROOT.is_symlink() or ROOT.is_junction() or RUNTIME.is_symlink() or RUNTIME.is_junction():
        raise IsolationError("invalid_runtime")
    deadline = time.monotonic() + timeout
    with (ROOT / "e5-runtime.lock").open("a+b") as stream:
        stream.seek(0)
        while True:
            if cancel and cancel.is_set():
                raise IsolationError("cancelled")
            if time.monotonic() >= deadline:
                raise IsolationError("queue_timeout")
            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except PermissionError:
                time.sleep(.05)
            else:
                break
        try:
            yield
        finally:
            msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)


def _packet(directory, worker, request, files, preflight):
    worker = Path(worker).resolve(strict=True)
    if not (worker.parent == Path(__file__).parent.resolve() or worker.parent == W / "tools"):
        raise IsolationError("untrusted_worker")
    packet = json.dumps({"source": worker.read_text(encoding="utf-8-sig"), "data": request,
                         "preflight": preflight},
                        allow_nan=False, ensure_ascii=False).encode()
    if len(packet) > 32 << 20 or len(files) > 256 or sum(map(len, files.values())) > 32 << 20:
        raise IsolationError("input_limit")
    inputs = directory / "inputs"
    inputs.mkdir()
    for name, data in files.items():
        path = Path(name)
        if path.anchor or not path.parts or path.as_posix() != name or any(
                part in {".", ".."} or part.endswith((" ", ".")) or ":" in part or
                os.path.isreserved(part) for part in path.parts):
            raise IsolationError("invalid_input_path")
        (inputs / path).parent.mkdir(parents=True, exist_ok=True)
        with (inputs / path).open("xb") as stream:
            stream.write(data)
    scratch = directory / "tmp"
    scratch.mkdir()
    (directory / "packet").write_bytes(packet)
    return scratch


def _usage(scratch, limits):
    size = count = 0
    # Marimo nests absolute cache paths under this already trusted scratch root.
    # Preserve long names in both scandir() and subsequent entry.stat() calls.
    base = str(scratch)
    if os.name == "nt" and not base.startswith("\\\\"):
        base = "\\\\?\\" + base
    queue = [base]
    while queue:
        with os.scandir(queue.pop()) as entries:
            for entry in entries:
                try:
                    info = entry.stat(follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise IsolationError("reparse")
                if stat.S_ISDIR(info.st_mode):
                    queue.append(entry.path)
                elif info.st_nlink > 1:
                    raise IsolationError("hardlink")
                size += info.st_size
                count += 1
                if count > limits.files:
                    raise IsolationError("file_count_limit", {"files": count})
                if size > limits.disk:
                    raise IsolationError("disk_limit", {"disk": size})
    return {"disk": size, "files": count}


def _decode(raw):
    def unique(pairs):
        obj = dict(pairs)
        if len(pairs) != len(obj):
            raise IsolationError("duplicate_result_key")
        return obj

    def finite(token):
        value = float(token)
        if not math.isfinite(value):
            raise IsolationError("invalid_result_number")
        return value

    try:
        obj = json.loads(raw.decode("utf8"), parse_constant=finite, parse_float=finite,
                         object_pairs_hook=unique)
    except (ValueError, RecursionError) as exc:
        raise IsolationError("invalid_result") from exc
    if not isinstance(obj, dict):
        raise IsolationError("invalid_result")
    return obj


def _execute(directory, scratch, limits, cancel, sid, stats):
    with ExitStack() as stack:
        inp = stack.enter_context((directory / "packet").open("rb"))
        read, write = os.pipe()
        stack.callback(os.close, read)
        err = os.dup(write)
        handles = [msvcrt.get_osfhandle(fd) for fd in (inp.fileno(), write, err)]
        try:
            for handle in handles:
                os.set_handle_inheritable(handle, True)
            launch_started=time.monotonic()
            job, proc = stack.enter_context(win.launch(RUNTIME, directory, limits, sid, handles))
            stats['launchSeconds']=time.monotonic()-launch_started
        finally:
            os.set_handle_inheritable(handles[0], False)
            os.close(write)
            os.close(err)
        stats.update({"policy": POLICY, "pid": proc.pid, "capabilities": 0, "activeLimit": 1})
        started = time.monotonic()
        output = bytearray()
        while True:
            status = win.wait(proc.proc, 10)
            if status not in (0, 258):
                raise IsolationError("worker_wait_failed")
            done = status == 0
            stats.update(win.metrics(job, proc.proc))
            stats["sampledPrivatePeak"] = max(stats.get("sampledPrivatePeak", 0), stats["privateBytes"])
            if stats["jobProcesses"] != 1 or stats["active"] > 1:
                raise IsolationError("process_limit")
            stats.update(_usage(scratch, limits))
            stats["diskPeak"] = max(stats.get("diskPeak", 0), stats["disk"])
            stats["filesPeak"] = max(stats.get("filesPeak", 0), stats["files"])
            stats["wall"] = time.monotonic() - started
            if cancel and cancel.is_set():
                raise IsolationError("cancelled")
            if stats["wall"] > limits.wall:
                raise IsolationError("wall_limit")
            if stats["cpu"] >= limits.cpu:
                raise IsolationError("cpu_limit")
            if stats["peak"] > limits.memory:
                raise IsolationError("memory_limit")
            if stats["written"] > limits.disk + limits.output:
                raise IsolationError("write_limit")
            while True:
                try:
                    available = _winapi.PeekNamedPipe(msvcrt.get_osfhandle(read), 0)[0]
                except BrokenPipeError:
                    break
                if not available:
                    break
                output.extend(os.read(read, min(available, 65536, limits.output+1-len(output))))
                stats["output"] = len(output)
                if "control" in stats and "probe" not in stats and b"\n" in output:
                    first = bytes(output).split(b"\n", 1)[0]
                    if not first.startswith(b"@local-probe@") or len(first) > 4096:
                        raise IsolationError("missing_probe")
                    stats["probe"] = evidence = _decode(first[len(b"@local-probe@"):])
                    if (evidence.get("pid") != proc.pid or not evidence.get("scratch")
                            or not evidence.get("tcp") or evidence.get("spawn") not in (5, 13, 367)
                            or any(evidence.get(k) not in (5, 13)
                                   for k in ("read", "write", "inputWrite", "runtimeWrite"))):
                        raise IsolationError("probe_isolation_failed")
                if len(output) > limits.output:
                    raise IsolationError("output_limit")
            # The IO snapshot precedes draining the pipe. Bytes already written
            # but not counted in stdout include files that have since vanished.
            if stats["written"] - len(output) > limits.disk:
                raise IsolationError("disk_limit")
            if done:
                break
        code = win.D()
        win.check(win.exit_code(proc.proc, win.ref(code)))
        stats["exit"] = code.value
        if code.value:
            if code.value == 75:
                raise IsolationError("memory_limit")
            raise IsolationError(f"worker_exit_{code.value:08x}")
        if "control" in stats and "probe" not in stats:
            raise IsolationError("missing_probe")
        prefix, sep, raw = bytes(output).rpartition(b"\n@sca-e5@")
        if not sep:
            raise IsolationError("missing_result")
        return _decode(raw)


def run(worker: Path, request: dict, *, files=None, cancel=None, limits=Limits(), stats=None):
    if os.name != "nt":
        raise IsolationError("isolation_unavailable")
    stats = {} if stats is None else stats
    if cancel and cancel.is_set():
        raise IsolationError("cancelled")
    stats.update(operation=request.get('op',worker.stem),worker=worker.name, limits=asdict(limits))
    with probe.record(_AUDIT, stats) if _AUDIT else nullcontext():
        try:
            return _run(worker, request, files, cancel, limits, stats)
        except IsolationError as exc:
            stats.update(exc.stats)
            stats["reason"] = str(exc)
            exc.stats = stats.copy()
            raise


def _run(worker, request, files, cancel, limits, stats):
    queued = time.monotonic()
    @contextmanager
    def acquire():
        with _single(cancel,max(120,limits.wall)):
            stats['waitSeconds']=time.monotonic()-queued
            yield
    with acquire(), scope.session(RUNTIME, stats) as (sid, directory, outside):
        stats["queueAndSetupSeconds"] = time.monotonic()-queued
        with probe.challenge(outside, directory, stats, IsolationError) if _AUDIT else nullcontext() as spec:
            scratch = _packet(directory, worker, request, files or {}, spec)
            stats["packetSha256"] = sha256((directory / "packet").read_bytes()).hexdigest()
            win.grant(directory, sid, "RX")
            win.grant(scratch, sid, "M")
            if cancel and cancel.is_set():
                raise IsolationError("cancelled")
            result = _execute(directory, scratch, limits, cancel, sid, stats)
    if cancel and cancel.is_set():
        raise IsolationError("cancelled", stats)
    return result
