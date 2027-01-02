"""Windows-only guarded file operations for the local disposable project."""
from __future__ import annotations

import ctypes as c
from ctypes import wintypes as w
from contextlib import contextmanager
import hashlib
import msvcrt
import os
from pathlib import Path
import stat

FIXTURES = Path(__file__).resolve().parents[5] / "fixtures"
MAX_FILE = 16 << 20


class HistoryError(RuntimeError):
    """The caller may show this reason but must not retry a write automatically."""


def require(ok, reason):
    if not ok:
        raise HistoryError(reason)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def identity(st):
    return f"{st.st_dev:x}.{st.st_ino:x}"


def inspect(path, *, directory=False, source=True):
    info = path.lstat()
    require(not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT, "禁止链接或联接")
    if directory:
        require(stat.S_ISDIR(info.st_mode), "目录无效")
    else:
        require(info.st_nlink == 1 and stat.S_ISREG(info.st_mode), "禁止硬链接或特殊文件")
        require(not source or info.st_size <= MAX_FILE, "源文件过大")
    return identity(info)


def check_directory(path):
    # This local course implementation has no authority over arbitrary workspaces.
    path = Path(path)
    require(path.is_absolute() and path.is_relative_to(FIXTURES)
            and ".." not in path.parts and path != FIXTURES, "仅限本轮实施样件")
    require(path.relative_to(FIXTURES).parts[0].casefold() not in ("original", "e5-runtime"), "受保护样件")
    current = FIXTURES
    inspect(current, directory=True)
    for segment in path.relative_to(FIXTURES).parts:
        require(segment and not os.path.isreserved(segment), "目录名称无效")
        current /= segment
        inspect(current, directory=True)
    require(str(path.resolve(strict=True)) == str(path), "目录路径存在别名")
    return inspect(path, directory=True)


def check_names(names):
    require(1 <= len(names) <= 256 and len(set(n.casefold() for n in names)) == len(names),
            "文件清单重复或超限")
    for name in names:
        require(name and Path(name).name == name and not os.path.isreserved(name)
                and name.endswith((".py", ".json")) and not name.startswith("."),
                "只允许本层声明的建模文件")


def exact_names(root, names):
    actual = set(os.listdir(root))
    require(set(names) <= actual, "文件缺失或名称变化")
    # The dedicated editor has no saved parameter or external dependency support.
    # Only its own non-model session directory may accompany the declared inputs.
    if ".sca-editor" in actual:
        inspect(root / ".sca-editor", directory=True)
        actual.remove(".sca-editor")
    added = actual - set(names)
    require(not any(n.casefold().endswith(".py") for n in added), "项目出现未声明的模块")
    require(not added, "项目出现未声明的文件、目录或参数覆盖")


kernel = c.WinDLL("kernel32", use_last_error=True)
open_file = kernel.CreateFileW
open_file.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
open_file.restype = w.HANDLE
rename_file = kernel.SetFileInformationByHandle
rename_file.argtypes = [w.HANDLE, c.c_int, w.LPVOID, w.DWORD]
rename_file.restype = w.BOOL
close = kernel.CloseHandle
close.argtypes = [w.HANDLE]


def _handle(path, access, sharing, flags):
    handle = open_file(str(path), access, sharing, None, 3, flags | 0x00200000, None)
    if handle == w.HANDLE(-1).value:
        raise c.WinError(c.get_last_error())
    return handle


@contextmanager
def pin(path, expected):
    """Keep a local directory from being renamed while using its file names."""
    handle = _handle(path, 0x80, 3, 0x02000000)
    try:
        require(check_directory(path) == expected, "工作目录已被替换")
        yield
    finally:
        close(handle)


@contextmanager
def pin_readonly_file(path):
    """Prevent a concurrent writer, rename or SQLite recovery during diagnostics."""
    expected = inspect(path, source=False)
    handle = _handle(path, 0x80000000, 1, 0)
    try:
        require(inspect(path, source=False) == expected, "只读核对期间文件已变化")
        yield
    finally:
        close(handle)


@contextmanager
def guarded(path, *, move=False):
    """Open the actual file, denying concurrent writers and renames."""
    prior = inspect(path)
    handle = _handle(path, 0x80000000 | (0x10000 if move else 0), 1, 0)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_BINARY | os.O_RDONLY)
    except Exception:
        close(handle)
        raise
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        require(info.st_nlink == 1 and identity(info) == prior and info.st_size <= MAX_FILE
                and not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT,
                "文件身份已变化")
        data = stream.read(MAX_FILE + 1)
        require(len(data) == info.st_size, "文件读取不完整")
        yield handle, data, {"id": prior, "sha": digest(data)}


def read_file(path):
    with guarded(path) as (_, data, item):
        return data, item


def move_checked(path, target, expected):
    """Rename by handle. Never replace the destination, including during rollback."""
    class Rename(c.Structure):
        _fields_ = [("replace", w.DWORD), ("directory", w.HANDLE), ("length", w.DWORD),
                    ("name", w.WCHAR * (len(str(target).encode("utf-16-le")) // 2 + 1))]

    with guarded(path, move=True) as (handle, _, item):
        require(item == expected, "文件内容或身份已变化")
        rename = Rename(0, None, len(str(target).encode("utf-16-le")), str(target))
        if not rename_file(handle, 3, c.byref(rename), c.sizeof(rename)):
            raise c.WinError(c.get_last_error())


def stage(path, data):
    with path.open("xb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    copy, item = read_file(path)
    require(copy == data, "暂存校验失败")
    return item
