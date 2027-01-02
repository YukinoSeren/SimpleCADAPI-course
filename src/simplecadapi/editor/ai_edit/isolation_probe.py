"""Local-only audit of the actual worker. No probes are switched on by API input."""
from __future__ import annotations

from contextlib import contextmanager
from hashlib import sha256
import json
import os
import select
import socket
import sys
import time
from uuid import uuid4


def _stack():
    labels = []
    frame = sys._getframe(1)
    while frame:
        module = frame.f_globals.get("__name__", "")
        if ".ai_edit." in module and "isolation" not in module:
            labels.append(f"{module.rsplit('.', 1)[-1]}.{frame.f_code.co_name}:{frame.f_lineno}")
        frame = frame.f_back
    return labels


@contextmanager
def record(out, stats):
    path = out / f"{time.time_ns()}-{uuid4().hex}.json"
    stats.update(hostPid=os.getpid(), calls=_stack(), startedNs=time.time_ns())
    try:
        yield
    except BaseException as exc:
        stats["failure"] = type(exc).__name__
        raise
    finally:
        with path.open("x", encoding="utf8") as log:
            json.dump(dict(stats, finishedNs=time.time_ns()), log, indent=2)


@contextmanager
def challenge(root, directory, stats, error):
    with socket.socket() as server, socket.socket(type=socket.SOCK_DGRAM) as udp:
        sentinel = root / "outside"
        sentinel.write_bytes(os.urandom(64))
        protected = directory / "probe-readonly"
        protected.write_bytes(os.urandom(64))
        before = [sha256(p.read_bytes()).hexdigest() for p in (sentinel, protected)]
        server.bind(("127.0.0.1", 0))
        server.listen()
        server.settimeout(1)
        udp.bind(("127.0.0.1", 0))
        udp.settimeout(1)
        with socket.create_connection(server.getsockname(), timeout=1):
            server.accept()[0].close()
        with socket.socket(type=socket.SOCK_DGRAM) as control:
            control.sendto(b"control", udp.getsockname())
        if udp.recvfrom(32)[0] != b"control":
            raise error("probe_control_failed")
        stats["control"] = dict(hostTcpUdp=True, before=before)
        try:
            yield {"sentinel": str(sentinel), "tcp": server.getsockname()[1], "udp": udp.getsockname()[1]}
        finally:
            received = select.select([server, udp], [], [], .05)[0]
            after = [sha256(p.read_bytes()).hexdigest() for p in (sentinel, protected)]
            stats["control"].update(tcpReceived=server in received, udpReceived=udp in received, after=after)
            if received or before != after:
                raise error("probe_isolation_failed")
