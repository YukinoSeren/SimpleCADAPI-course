"""Loopback ASGI substitute outside a real MarimoKernel HTTP connection."""
import asyncio
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import time

import uvicorn

from simplecadapi.editor.kernel import MarimoKernel

NOTEBOOK = """import marimo
app = marimo.App()

@app.cell
def _():
    return

if __name__ == "__main__":
    app.run()
"""


def wait_for(condition, limit=20):
    deadline = time.monotonic() + limit
    while not condition():
        if time.monotonic() > deadline:
            raise TimeoutError("observation did not arrive")
        time.sleep(0.02)


def kernel_code(marker, release):
    return (
        f"import pathlib, asyncio\n"
        f"pathlib.Path({str(marker)!r}).touch()\n"
        f"for _cad_probe in range(500):\n"
        f"    if pathlib.Path({str(release)!r}).exists():\n"
        f"        break\n"
        f"    await asyncio.sleep(0.02)\n"
        f"print('inner-finished')\n"
    )


def verify_outer_disconnect(kernel, folder, before_inner):
    marker = folder / f"received-{before_inner}"
    release = folder / f"release-{before_inner}"
    gate = threading.Event()
    job_received = threading.Event()
    outer_disconnected = threading.Event()
    finished = threading.Event()
    results = []

    def worker():
        if not gate.wait(15) or before_inner:
            return
        results.append(kernel.execute(kernel_code(marker, release)))
        finished.set()

    async def app(scope, receive, send):
        assert scope["type"] == "http"
        assert (await receive())["type"] == "http.request"
        job_received.set()
        assert (await receive())["type"] == "http.disconnect"
        outer_disconnected.set()

    listening = socket.socket()
    listening.bind(("127.0.0.1", 0))
    server = uvicorn.Server(uvicorn.Config(app, lifespan="off", log_level="warning"))
    server_thread = threading.Thread(target=server.run, kwargs={"sockets": [listening]}, daemon=True)
    server_thread.start()
    work = threading.Thread(target=worker, daemon=True)
    work.start()
    try:
        wait_for(lambda: server.started)
        with socket.create_connection(listening.getsockname(), timeout=5) as client:
            client.sendall(b"POST /probe HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n")
            assert job_received.wait(5)
            if not before_inner:
                gate.set()
                wait_for(marker.exists)
        assert outer_disconnected.wait(5)
        if before_inner:
            assert not marker.exists()
            # This queued substitute is discarded before reaching the real kernel.
            release.touch()
        else:
            assert marker.exists() and not finished.is_set()
            release.touch()
            assert finished.wait(15) and "inner-finished" in results[0]["log"]
        print(json.dumps({"outer_http_disconnect": True,
                          "inner_received_at_disconnect": marker.exists(),
                          "inner_finished_before_next": finished.is_set(),
                          "case": "queued" if before_inner else "running"}))
    finally:
        release.touch()
        if not before_inner:
            gate.set()
            work.join(15)
        else:
            gate.set()
            work.join(5)
        server.should_exit = True
        server_thread.join(5)
        listening.close()


def main():
    with tempfile.TemporaryDirectory(prefix="cad-transport-") as directory:
        folder = Path(directory)
        notebook = folder / "probe.py"
        notebook.write_text(NOTEBOOK, encoding="utf-8")
        with socket.socket() as port:
            port.bind(("127.0.0.1", 0))
            base_port = port.getsockname()[1] - 1
        kernel = MarimoKernel(notebook, server_port=base_port)
        try:
            kernel.start(timeout=20)
            initial = kernel.execute("print('baseline-ready')")
            assert initial["success"] and "baseline-ready" in initial["log"]
            verify_outer_disconnect(kernel, folder, before_inner=True)
            verify_outer_disconnect(kernel, folder, before_inner=False)
            final = kernel.execute("print('next-completed')")
            assert final["success"] and "next-completed" in final["log"]
            print("real inner kernel accepted the next command")
        finally:
            # Stop the session child as well as the Marimo server started by this probe.
            if os.name == "nt" and kernel.alive:
                subprocess.run(["taskkill", "/PID", str(kernel._process.pid), "/T", "/F"],
                               capture_output=True, check=True)
            kernel.stop()


if __name__ == "__main__":
    main()
