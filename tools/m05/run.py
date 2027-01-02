"""Run the M-05 cases in isolated sample copies. Requires the source SDK and built editor."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
from contextlib import contextmanager

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
MOUNT = "u_link_motor_mount"
CASES = ("controls", "main", "cold", "success", "error", "axis")
LAUNCH = """
import sys, importlib.metadata as meta, simplecadapi as s, simplecadapi._cpp._native as native
from simplecadapi.cli import main
from pathlib import Path
print(sys.version, s.__file__, meta.version('simplecadapi'), native.__file__, flush=True)
assert Path(s.__file__).resolve().is_relative_to(Path('src').resolve())
main()
"""


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, encoding="utf-8").strip()


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def occupied(port):
    with socket.socket() as conn:
        conn.settimeout(0.3)
        return conn.connect_ex(("127.0.0.1", port)) == 0


@contextmanager
def serve(model, folder, port, *, approved_assistants=False):
    if any(occupied(n) for n in (port, port + 1)):
        raise RuntimeError(f"Busy port pair at {port}")
    home = folder / "profile"
    home.mkdir()
    # Offline test servers require local paths and explicit fixture identity only.
    inherited = {k: os.environ[k] for k in ('SYSTEMROOT','WINDIR','COMSPEC','PATH','PATHEXT','SYSTEMDRIVE',
                 'PYTHONPATH','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS') if k in os.environ}
    inherited.update(APPDATA=str(home), LOCALAPPDATA=str(home), TMPDIR=str(home))
    if os.environ.get('SCA_OFFLINE_FIXTURE'):
        names = ('SYSTEMROOT','WINDIR','COMSPEC','PATH','PATHEXT','SYSTEMDRIVE',
                 'PYTHONPATH','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS',
                 'SCA_OFFLINE_FIXTURE','SCA_OFFLINE_SEED','SCA_LOCAL_PROBE','SCA_OFFLINE_INSPECT')
        inherited = {key: os.environ[key] for key in names if key in os.environ}
        inherited.update(APPDATA=str(home), LOCALAPPDATA=str(home), TMPDIR=str(home),
                         SCA_OFFLINE_STOP=str(home/'stop-editor'))
        if approved_assistants:
            raise ValueError('此试用版未授权真实助手。')
        if os.environ.get('SCA_CODEX_FIXTURE')=='1' and inherited.get('SCA_OFFLINE_INSPECT')=='0':
            inherited['SCA_CODEX_FIXTURE']='1'
    env = dict(inherited, HOME=str(home), USERPROFILE=str(home), TMP=str(home),
               TEMP=str(home), PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1",
               NO_PROXY="localhost,127.0.0.1,::1", OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1")
    cmd = [sys.executable, "-u", "-c", LAUNCH, "edit", str(model),
           "--host", "127.0.0.1", "--port", str(port), "--no-browser"]
    with (folder / "server.log").open("w", encoding="utf8") as stream:
        print(cmd, file=stream, flush=True)
        p = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=stream, stderr=subprocess.STDOUT)
        try:
            for _ in range(900):
                if p.poll() is not None:
                    raise RuntimeError(f"Editor exited. See {folder}/server.log")
                if occupied(port):
                    yield f"http://127.0.0.1:{port}/"
                    return
                time.sleep(0.2)
            raise TimeoutError("Editor startup")
        finally:
            if p.poll() is None and env.get("SCA_OFFLINE_FIXTURE"):
                # Give active AppContainers time to close the job, revoke grants
                # and delete their own profiles. The sentinel is outside the model.
                (home / "stop-editor").touch()
                try:
                    p.wait(timeout=160)
                except subprocess.TimeoutExpired:
                    print("Offline editor shutdown timed out",file=stream,flush=True)
            if p.poll() is None:
                # Only the process tree we launched for this case.
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], stdout=stream)
                else:
                    p.terminate()
                p.wait(timeout=15)


def run(case, out, backend, port):
    folder = out / backend / case
    folder.mkdir(parents=True, exist_ok=False)
    control = case == "controls"
    src = HERE / "controls" if control else ROOT / "examples" / MOUNT
    sample = folder / "model" / src.name
    shutil.copytree(src, sample, ignore=shutil.ignore_patterns("__pycache__", ".sca*", "out"))
    hashes = {p.name: digest(p) for p in src.iterdir() if p.suffix in (".py", ".json")}
    assert all(digest(sample / k) == h for k, h in hashes.items()), "Model bytes changed"
    model = sample / ("pair.py" if control else MOUNT + ".py")
    manifest = dict(commit=git("rev-parse", "HEAD"), status=git("status", "--short"),
                    case=case, backend=backend, model=str(model), sha256=hashes,
                    lock=digest(ROOT / "editor-web/package-lock.json"), python=sys.executable,
                    scripts={p.name: digest(p) for p in HERE.iterdir() if p.suffix in (".cjs", ".py")})
    (folder / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf8")
    print(time.strftime("%H:%M:%S"), backend, case, manifest["commit"], flush=True)
    with serve(model, folder, port) as url, (folder / "browser.log").open("w", encoding="utf8") as log:
        script = HERE / ("controls.cjs" if control else "browser.cjs")
        cmd = ["node", str(script), url, str(folder), backend]
        if not control:
            cmd += [case]
        try:
            subprocess.run(cmd, cwd=ROOT, check=True, stdout=log, stderr=subprocess.STDOUT, timeout=900)
        finally:
            print((folder / "browser.log").read_text(encoding="utf8", errors="replace")[-2000:], flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    parser.add_argument("backend", choices=["WebGL2", "WebGPU", "both"])
    parser.add_argument("cases", nargs="*")
    parser.add_argument("--port", default=18960, type=int)
    args = parser.parse_args()
    for backend in (("WebGL2", "WebGPU") if args.backend == "both" else [args.backend]):
        for case in args.cases or CASES:
            if case not in CASES:
                parser.error(f"Choose from {CASES}")
            run(case, args.out.resolve(), backend, args.port)
