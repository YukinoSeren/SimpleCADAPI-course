"""Install the Windows editor in a fresh, local directory outside the checkout."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
ENTRY = "打开 SimpleCAD.cmd"
NATIVE = "simplecadapi/_cpp/_native.cp313-win_amd64.pyd"


def digest(path):
    if path.resolve(strict=True) != path or not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError(f"Expected a regular unlinked file: {path}")
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def source_tree(root, extensions):
    for folder, dirs, names in root.walk():
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d != "__pycache__")
        for name in dirs:
            path = folder / name
            if path.is_junction() or path.is_symlink():
                raise ValueError(f"Unexpected directory link: {path}")
        for name in sorted(names):
            path = folder / name
            if not name.startswith(".") and path.suffix in extensions:
                yield path


def create(destination, sdk, env):
    if (os.name != "nt" or sys.version_info[:2] != (3, 13) or sys.maxsize <= 2**32
            or not __debug__ or not sys.flags.isolated or not sys.dont_write_bytecode
            or not sys.flags.no_site or sys.prefix != sys.base_prefix):
        raise RuntimeError("Use a standalone 64-bit Windows CPython 3.13 with -BSI.")
    python = Path(sys.executable)
    windowed = python.with_name("pythonw.exe")
    if python.name.lower() != "python.exe" or not windowed.is_file():
        raise RuntimeError("Full CPython with pythonw.exe required.")
    for path in (destination, sdk, env):
        if path.resolve() != path or path.drive.startswith("\\\\") or ";" in str(path):
            raise ValueError(f"Use a local, link-free directory without semicolons: {path}")
    if any(destination.is_relative_to(parent) for parent in (REPO, sdk, env, Path(sys.base_prefix))):
        raise ValueError("Install outside the source tree, Python, SDK and dependency folders.")
    native_hash = digest(sdk / NATIVE)
    if not (env / "marimo").is_dir() or not (env / "stl").is_dir():
        raise ValueError("Expected the editor's dedicated dependency directory.")
    package = REPO / "src/simplecadapi"
    web = package / "editor/webui"
    if not (web / "index.html").is_file() or not any((web / "assets").glob("*.js")):
        raise FileNotFoundError("Build the editor-web bundle before deployment.")
    destination.mkdir(parents=True, exist_ok=False)
    (destination / "session/runs").mkdir(parents=True)
    tmp = destination / "session/tmp"
    tmp.mkdir()
    files = {}

    def install(name, source=None, data=None):
        out = destination / name
        if out.resolve() != out or not out.is_relative_to(destination) or out.exists():
            raise ValueError(f"Unexpected destination: {name}")
        out.parent.mkdir(parents=True, exist_ok=True)
        if source is not None:
            expected = digest(source)
            shutil.copyfile(source, out)
        else:
            expected = hashlib.sha256(data).hexdigest()
            with out.open("xb") as stream:
                stream.write(data)
        if digest(out) != expected:
            raise ValueError(f"Copy mismatch: {name}")
        files[name] = expected

    for src in source_tree(package, {".py", ".json", ".pyi", ".typed", ".md"}):
        if not src.is_relative_to(web):
            install("src-course/" + src.relative_to(REPO).as_posix(), src)
    # Install the localized desktop extension only in the private editor copy.
    extension = HERE / "ai_edit"
    if extension.resolve(strict=True) != extension or not (extension / "__init__.py").is_file():
        raise ValueError("Expected a local desktop extension directory.")
    for src in source_tree(extension, {".py", ".json"}):
        install("src-course/src/simplecadapi/editor/ai_edit/" + src.relative_to(extension).as_posix(), src)
    for src in source_tree(web, {".html", ".js", ".css", ".svg", ".woff2", ".png", ".ico"}):
        install("src-course/" + src.relative_to(REPO).as_posix(), src)
    for folder in ("samples", "fixtures/original"):
        for src in source_tree(HERE / folder, {".py", ".json"}):
            install(src.relative_to(HERE).as_posix(), src)
    install("src-course/tools/m05/run.py", REPO / "tools/m05/run.py")
    install("tools/studio.py", HERE / "studio.py")
    install("tools/e5_prepare.py", HERE / "e5_prepare.py")
    install("desktop/main.py", HERE / "desktop/main.py")
    install("assistant-policy.json", data=b'{"version":1,"grants":[]}\n')
    paths = dict(python=str(python), sdk=str(sdk), env=str(env))
    install("desktop/paths.json", data=json.dumps(paths, indent=2).encode("utf8"))

    # Rebuild the sandbox in this deployment. Never import an application model here.
    child = {key: os.environ[key] for key in
             ("SystemRoot", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "SYSTEMDRIVE") if key in os.environ}
    child.update(TEMP=str(tmp), TMP=str(tmp))
    print("正在准备独立的隔离运行时", destination, flush=True)
    with (destination / "session/sdk.log").open("xb") as log:
        subprocess.run([str(python), "-BSI", "-X", "utf8", "tools/e5_prepare.py"],
                       cwd=destination, env=child, stdout=log, stderr=subprocess.STDOUT, check=True)
    prefix = "fixtures/e5-runtime/"
    for name, expected in list(files.items()):
        if name.startswith("src-course/src/simplecadapi/") and name.endswith(".py"):
            mirror = prefix + "sdk/" + name.removeprefix("src-course/src/")
            if digest(destination / mirror) != expected:
                raise ValueError(f"Sandbox source mismatch: {name}")
            files[mirror] = expected
    for name, expected in (
        ("python.exe", digest(python)),
        ("entry.py", files["src-course/src/simplecadapi/editor/ai_edit/isolation_entry.py"]),
        ("sdk/" + NATIVE, native_hash),
        ("sdk/.ready", hashlib.sha256(b"").hexdigest()),
    ):
        if digest(destination / prefix / name) != expected:
            raise ValueError(f"Sandbox runtime mismatch: {name}")
        files[prefix + name] = expected
    # Only the generated local shortcut knows the machine's Python installation.
    cmd = (HERE / "desktop/open.cmd").read_text("utf8")
    cmd = cmd.replace("@PYTHONW@", str(windowed).replace("%", "%%"))
    install(ENTRY, data=cmd.replace("\n", "\r\n").encode("utf8"))
    with (destination / "identity.json").open("x", encoding="utf8") as out:
        json.dump(files, out, sort_keys=True, indent=2)
    print(f"已核对 {len(files)} 个文件。请双击 {destination / ENTRY}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="new installation directory")
    parser.add_argument("--sdk", required=True, type=Path, help="dedicated native SDK package root")
    parser.add_argument("--env", required=True, type=Path, help="dedicated editor dependency root")
    args = parser.parse_args()
    create(args.out.absolute(), args.sdk.absolute(), args.env.absolute())
