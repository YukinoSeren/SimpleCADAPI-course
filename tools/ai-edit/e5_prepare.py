"""Materialize the offline, read-only SDK used by the Windows sandbox."""
from pathlib import Path
import json
import shutil
import sys

W = Path(__file__).resolve().parents[1]
SRC = W / "src-course/src/simplecadapi"
sys.path.insert(0, str(SRC / "editor/ai_edit"))


R = W / "fixtures/e5-runtime"
PY = Path(sys.base_prefix)
PATHS = json.loads((W / "desktop/paths.json").read_bytes())
SDK = Path(PATHS["sdk"])
ENV = Path(PATHS["env"])
IGNORE = shutil.ignore_patterns("site-packages", "__pycache__", "*.pyc", ".git", "webui",
                                "test", "tests", "*.pth", ".lock")


def mirror(src, dest):
    if src.is_symlink() or src.is_junction():
        raise OSError("unsupported link")
    if src.is_dir():
        shutil.copytree(src, dest, ignore=IGNORE, dirs_exist_ok=True, copy_function=shutil.copyfile)
    else:
        shutil.copyfile(src, dest)


def build():
    assert sys.version_info[:2] == (3, 13)
    R.mkdir()
    for name in ["Lib", "DLLs", "python3.dll", "python313.dll", "python.exe",
                 "vcruntime140.dll", "vcruntime140_1.dll"]:
        mirror(PY / name, R / name)
    mirror(SRC / "editor/ai_edit/isolation_entry.py", R / "entry.py")
    dest = R / "sdk"
    dest.mkdir(exist_ok=True)
    # Exclude Jedi's static editor-completion databases from model runs.
    # No candidate may import from the host to fill a missing dependency.
    for item in SDK.iterdir():
        if item.name.startswith(".") or item.is_symlink() or item.is_junction():
            continue
        if item.name == "jedi":
            shutil.copytree(item, dest / item.name, dirs_exist_ok=True, copy_function=shutil.copyfile,
                            ignore=shutil.ignore_patterns("typeshed", "django-stubs", "__pycache__", "*.pyc"))
            continue
        if not item.name.startswith("marimo-") and item.name not in {"__pycache__", "bin", "share", "include", "playwright",
                            "simplecadapi", "marimo"}:
            mirror(item, dest / item.name)
    marimo_info, = ENV.glob("marimo-*.dist-info")
    for name in ["marimo", marimo_info.name, "python_utils", "stl", "trimesh"]:
        mirror(ENV / name, dest / name)
    for name in ["PIL", "cryptography", "matplotlib", "cycler", "kiwisolver", "dateutil",
                 "six.py", "contourpy", "cffi", "_cffi_backend.cp313-win_amd64.pyd"]:
        path = PY / "Lib/site-packages" / name
        if path.exists():
            mirror(path, dest / name)
    (dest / ".ready").touch()
    mirror(SRC, dest / "simplecadapi")
    native = Path("simplecadapi/_cpp/_native.cp313-win_amd64.pyd")
    mirror(SDK / native, dest / native)


if __name__ == "__main__":
    from isolation import _single
    with _single(None, 120):
        build()
