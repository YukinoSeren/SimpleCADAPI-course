"""Prepare one disposable Windows QA installation. The regular desktop stays offline."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

HERE = Path(__file__).resolve().parent


def execute(args):
    root = args.out.absolute()
    if root.exists() or not __debug__ or not sys.flags.isolated or os.name != "nt":
        raise ValueError("Use -BSI on Windows with a fresh output path.")
    subprocess.run([sys.executable, "-BSI", "-X", "utf8", str(HERE.parent / "deploy.py"),
                    "--out", str(root), "--sdk", str(args.sdk), "--env", str(args.env)], check=True)
    policy = json.loads((root / "assistant-policy.json").read_bytes())
    assert policy == {"version": 1, "grants": []}
    identity = root / "identity.json"
    files = json.loads(identity.read_bytes())
    (root / "qa-only.txt").write_text(root.as_posix(), encoding="utf8")
    for folder in ("tmp", "evidence", "tests", "drivers", "simulator"):
        (root / folder).mkdir(exist_ok=True)
    for src in [*HERE.glob("tests/*.py"), *HERE.glob("simulator/*.py"),
                HERE / "audit_guard.py", *HERE.glob("*.cjs")]:
        dest = root / ("tools" if src.name == "audit_guard.py" else
                       "drivers" if src.suffix == ".cjs" else src.parent.name) / src.name
        if dest.exists() or src.resolve() != src:
            raise ValueError(src)
        shutil.copyfile(src, dest)
        checksum = hashlib.sha256(dest.read_bytes()).hexdigest()
        assert checksum == hashlib.sha256(src.read_bytes()).hexdigest()
        files[dest.relative_to(root).as_posix()] = checksum
    identity.write_text(json.dumps(files, sort_keys=True, indent=2), encoding="utf8")
    allowed = ("SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATH", "PATHEXT",
               "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "NODE_PATH")
    env = {k: os.environ[k] for k in allowed if k in os.environ}
    paths = json.loads((root / "desktop/paths.json").read_bytes())
    env.update(PYTHONPATH=os.pathsep.join([paths["env"], str(root / "src-course/src"), paths["sdk"]]),
               PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", SCA_LOCAL_PROBE="1",
               TEMP=str(root / "tmp"), TMP=str(root / "tmp"), TMPDIR=str(root / "tmp"),
               NO_PROXY="127.0.0.1,localhost", SCA_CODEX_FIXTURE="1",
               OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1")
    py = [sys.executable, "-B", "-s"]
    with (root / "evidence/unittest.log").open("xb") as log:
        run = subprocess.run([*py, "-m", "unittest", "discover", "-s", "tests", "-p", "*.py", "-v"],
                             cwd=root, env=env, stdout=log, stderr=subprocess.STDOUT)
    run.check_returncode()
    print("Unit tests passed", flush=True)
    if not args.browser:
        return
    # Playwright resolves its system Chrome channel through ProgramFiles on Windows.
    browser_env = {**env, "ProgramFiles": os.environ["ProgramFiles"]}
    browser_env.pop("SCA_CODEX_FIXTURE")
    for name in ("proposal", "depth"):
        env["SCA_CODEX_FIXTURE"] = "1" if name == "proposal" else "0"
        folder = root / "fixtures" / name
        port = str(args.port)
        with subprocess.Popen([*py, "tools/studio.py", name, "--offline", "--sample", "plate", "--port", port],
                              cwd=root, env=env) as editor:
            try:
                deadline = time.monotonic() + 210
                while not list(folder.glob("run-*/READY")):
                    if editor.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError("Editor did not start")
                    time.sleep(0.5)
                ready, = folder.glob("run-*/READY")
                assert ready.read_text() == f"http://127.0.0.1:{port}/"
                cases = [("check-list", "negative"), ("check-list", "positive")] if name == "proposal" else [("check-depth",)]
                for driver, *options in cases:
                    subprocess.run(["node", "-r", "./drivers/ui.cjs", "drivers/" + driver + ".cjs",
                                    port, "webgpu", *options], env=browser_env, cwd=root, check=True)
            finally:
                for run_dir in folder.glob("run-*"):
                    (run_dir / "STOP").touch()
            if editor.wait(timeout=210) != 0:
                raise RuntimeError("Editor did not shut down cleanly")
    routing = (root / "evidence/browser-routing.jsonl").read_text("utf8").splitlines()
    assert len(routing) == 3
    for line in routing:
        record = json.loads(line)
        assert not record["foreign"] and record["offline"] and all(record["offline"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("out", "sdk", "env"):
        parser.add_argument("--" + key, required=True, type=Path)
    parser.add_argument("--browser", action="store_true", help="Run the Chrome/WebGPU cases too")
    parser.add_argument("--port", type=int, default=21810)
    execute(parser.parse_args())
