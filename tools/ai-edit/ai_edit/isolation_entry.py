"""Private bootstrap script copied to the read-only interpreter directory."""
from pathlib import Path
import json
import os
import sys

sdk = Path(__file__).parent / "sdk"
if (sdk / "simplecadapi.libs").is_dir():
    dlls = os.add_dll_directory(str(sdk / "simplecadapi.libs"))
sys.path.append(str(sdk))
request = json.loads(sys.stdin.buffer.read())


def preflight(spec):
    """Run in the exact token and process that will execute this specific request."""
    import socket
    import subprocess

    def attempt(fn):
        try:
            fn()
        except OSError as exc:
            return getattr(exc, "winerror", None) or exc.errno or -1
        return 0

    def open_write(path):
        # Check write access without changing a protected byte.
        with path.open("r+b"):
            pass

    def connect():
        with socket.create_connection(("127.0.0.1", spec["tcp"]), timeout=1):
            pass

    outside = Path(spec["sentinel"])
    scratch = Path("tmp/preflight")
    scratch.write_bytes(b"ok")
    result = dict(pid=os.getpid(), scratch=scratch.read_bytes() == b"ok",
                  read=attempt(outside.read_bytes), write=attempt(lambda: open_write(outside)),
                  inputWrite=attempt(lambda: open_write(Path("probe-readonly"))),
                  runtimeWrite=attempt(lambda: open_write(Path(__file__))),
                  tcp=attempt(connect),
                  spawn=attempt(lambda: subprocess.run([sys.executable, "-BSI", "-c", "pass"])))
    scratch.unlink()
    with socket.socket(type=socket.SOCK_DGRAM) as udp:
        result["udp"] = attempt(lambda: udp.sendto(b"appcontainer", ("127.0.0.1", spec["udp"])))
    print("@local-probe@" + json.dumps(result), flush=True)
    if (not result["scratch"] or result["tcp"] == 0 or result["spawn"] not in (5, 13, 367)
            or any(result[k] not in (5, 13) for k in ("read", "write", "inputWrite", "runtimeWrite"))):
        sys.exit(76)


if request.get("preflight"):
    preflight(request["preflight"])
worker = {"__name__": "e5_worker", "__file__": "worker.py"}
try:
    exec(compile(request["source"], "worker.py", "exec"), worker)
    result = worker["main"](request["data"])
except MemoryError:
    sys.exit(75)
# Drain TextIOWrapper before the binary frame. Large unbuffered writes can
# otherwise overtake pending diagnostics and leave extra bytes after the JSON.
sys.stdout.flush()
sys.stderr.flush()
sys.stdout.buffer.write(b"\n@sca-e5@"+json.dumps(result, ensure_ascii=False, allow_nan=False).encode())

sys.stdout.buffer.flush()
