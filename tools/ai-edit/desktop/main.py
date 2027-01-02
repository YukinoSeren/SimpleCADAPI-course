"""SimpleCAD Windows launcher — no shell prompts, profile discovery or host notebook execution."""
import ctypes
from contextlib import ExitStack
import hashlib
import http.client
import json
import msvcrt
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import threading
import time
import traceback
from uuid import uuid4


W = Path(__file__).absolute().parents[1]
SESSION = W / "session"
ACTIVE = SESSION / "active.json"
RECENT = W / "fixtures/recent.json"
CHROME = Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Google/Chrome/Application/chrome.exe"
SAMPLES = {"plate":"双孔安装板", "shared":"共享参数孔组", "slider":"滑块", "slotted":"通槽与通孔",
           "ribbed":"居中加强筋", "b60":"B60 装配", "assembly":"装配参数板", "inspection":"U 形装配（检查）"}
PORTS = range(21730,21750,2)
STARTED = time.monotonic()
READY = threading.Event()
status = "正在检查本机组件"


def safe(path, directory=False):
    st = path.lstat()
    if (path.resolve(strict=True) != path or st.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode) and st.st_nlink==1)):
        raise ValueError("检测到不安全的链接或路径")
    return path


def read(path):
    return json.loads(safe(path).read_bytes())


def save(path, data):
    safe(path.parent, True)
    tmp = path.with_name(uuid4().hex + ".tmp")
    with tmp.open("x", encoding="utf8") as file:
        json.dump(data, file)
        file.flush()
        os.fsync(file.fileno())
    if path.exists():
        safe(path)
    os.replace(tmp, path)


def log(message):
    out = SESSION / "startup.log"
    if out.exists():
        safe(out)
    with out.open("a", encoding="utf8") as file:
        print(time.strftime("%Y-%m-%d %H:%M:%S"), f"[{os.getpid()}]", message, file=file)


def verify():
    if not __debug__ or not sys.flags.isolated or sys.version_info[:2] != (3,13):
        raise RuntimeError("请使用随附的双击启动入口和 Python 3.13。")
    files = read(W / "identity.json")
    if "desktop/paths.json" not in files:
        raise RuntimeError("未找到部署路径记录。请重新部署。")
    if read(W / "assistant-policy.json") != {"version":1, "grants":[]}:
        raise RuntimeError("离线授权状态不符。")
    for name, sha in files.items():
        path = W / name
        if not path.is_relative_to(W) or ".." in path.parts:
            raise ValueError("部署文件超出范围。")
        with safe(path).open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != sha:
                raise RuntimeError("程序或示例校验失败，请核对部署。")
    paths = read(W / "desktop/paths.json")
    sdk, env = Path(paths["sdk"]), Path(paths["env"])
    current = Path(sys.executable).with_name("python.exe")
    for folder in (sdk, env):
        safe(folder, True)
    if not CHROME.is_file() or current != Path(paths["python"]):
        raise RuntimeError("请检查本机 Chrome 和部署时的 Python 环境。")
    for path, key in ((sdk / "simplecadapi/_cpp/_native.cp313-win_amd64.pyd",
                       "fixtures/e5-runtime/sdk/simplecadapi/_cpp/_native.cp313-win_amd64.pyd"),
                      (current,"fixtures/e5-runtime/python.exe")):
        with safe(path).open("rb") as file:
            if hashlib.file_digest(file, "sha256").hexdigest() != files[key]:
                raise RuntimeError("本机 Python 或建模组件已更新，请重新构建。")
    for folder in ("samples","fixtures/original","src-course/src/simplecadapi","tools","src-course/tools/m05","desktop"):
        for path in (W / folder).rglob("*"):
            if path.is_dir():
                safe(path, True)
            elif path.relative_to(W).as_posix() not in files:
                raise RuntimeError("检测到未登记的程序或样件文件。")
    for key in ("SCA_APPROVED_ASSISTANTS", "SCA_CODEX_FIXTURE", "SCA_LOCAL_PROBE"):
        os.environ.pop(key, None)
    os.environ["PYTHONPATH"] = os.pathsep.join(map(str, (env, W / "src-course/src", sdk)))
    sys.path.insert(0, str(W / "tools"))


def browser(url):
    global status
    status = "正在打开编辑器"
    profile = SESSION / "browser"
    profile.mkdir(exist_ok=True)
    safe(profile, True)
    args = [str(CHROME), "--user-data-dir="+str(profile), "--app="+url, "--start-maximized",
            "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-background-mode",
            "--disable-background-networking", "--disable-component-update", "--disable-extensions",
            "--disable-default-apps", "--disable-domain-reliability", "--disable-client-side-phishing-detection",
            "--disable-features=OptimizationHints,MediaRouter,Translate,AutofillServerCommunication",
            "--disable-breakpad", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
    subprocess.Popen(args, cwd=SESSION, stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    READY.set()


def probe(port, token):
    if type(port) is not int or port not in PORTS:
        raise ValueError("端口不属于本次部署")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", "/api/desktop")
        response = conn.getresponse()
        menu = json.loads(response.read(1 << 20))
        if response.status != 200 or menu.get("session") != token:
            raise ValueError("当前服务身份不符")
        return menu
    finally:
        conn.close()


def reuse():
    global status
    status = "正在连接已启动的编辑器"
    for _ in range(420):
        try:
            active = read(ACTIVE)
            port = active["port"]
            probe(port,active["session"])
            browser(f"http://127.0.0.1:{port}/")
            log(f"复用服务 {port}")
            return
        except (OSError, ValueError, KeyError, http.client.HTTPException):
            time.sleep(.5)
    raise RuntimeError("编辑器未响应，请关闭旧窗口后重试。")


def entry(name, sample):
    if not re.fullmatch("part-[0-9]{5,9}",name) or sample not in SAMPLES:
        raise ValueError("副本索引不正确")
    return dict(id=name, sample=sample, label=f"{SAMPLES[sample]} · {int(name[5:]):02d}")


def catalogue():
    records = read(RECENT) if RECENT.exists() else []
    return [entry(name, sample) for name, sample in records]


def next_item(command, recent):
    if command and "resume" in command:
        return next(x for x in recent if x["id"] == command["resume"]), True
    if not command and recent:
        return recent[0], True
    sample = command["sample"] if command else next(iter(SAMPLES))
    number = max((int(x["id"][5:]) for x in recent), default=0) + 1
    while (W / f"fixtures/part-{number:05d}").exists():
        number += 1
    return entry(f"part-{number:05d}", sample), False


class Window:
    def __init__(self, command=None):
        global status
        from studio import prepare
        from run import serve, occupied
        recent = catalogue()
        project, resume = next_item(command, recent)
        name, sample = project["id"], project["sample"]
        status = "正在打开" + SAMPLES[sample]
        self.port = next((p for p in PORTS if not occupied(p) and not occupied(p+1)),None)
        if self.port is None:
            raise RuntimeError("本机启动端口均在使用。请稍后重试。")
        self.token = uuid4().hex
        self.run = SESSION / "runs" / self.token
        self.run.mkdir()
        safe(self.run,True)
        _, model = prepare(name, sample, resume)
        os.environ["SCA_OFFLINE_INSPECT"] = "1" if sample=="inspection" else "0"
        recent = [project] + [x for x in recent if x["id"] != name]
        menu = dict(session=self.token, active=project, recent=recent,
                    samples=[dict(id=k,label=v) for k,v in SAMPLES.items()])
        save(self.run / "menu.json", menu)
        status = "正在隔离环境中重建" + SAMPLES[sample]
        log(f"打开 {name} {sample}，重开={resume}，端口={self.port}，记录={self.run.name}")
        with ExitStack() as stack:
            self.url = stack.enter_context(serve(model,self.run,self.port))
            if self.url != f"http://127.0.0.1:{self.port}/":
                raise RuntimeError("服务仅允许本地访问。")
            probe(self.port,self.token)
            save(RECENT,[(x["id"],x["sample"]) for x in recent])
            save(ACTIVE,dict(port=self.port,session=self.token))
            self.stack = stack.pop_all()
        log(f"就绪 {self.port}，累计 {time.monotonic()-STARTED:.2f} s")

    def close(self):
        self.stack.close()
        log(f"关闭 {self.port}")

    def request(self):
        for path in self.run.glob("*.request"):
            if not re.fullmatch("[a-f0-9]{32}", path.stem):
                continue
            claimed = path.with_suffix(".claimed")
            safe(path).rename(claimed)
            return read(claimed), path.with_suffix(".answer")
        return None, None


def supervise():
    global status
    verify()
    lock = SESSION / "launch.lock"
    if lock.exists():
        safe(lock)
    with lock.open("a+b") as guard:
        guard.seek(0)
        try:
            msvcrt.locking(guard.fileno(), msvcrt.LK_NBLCK, 1)
        except PermissionError:
            reuse()
            return
        save(ACTIVE,{})
        window = Window()
        try:
            browser(window.url)
            last_attached = time.monotonic()
            failures = 0
            previous_probe = 0
            while True:
                command, answer = window.request()
                if command is not None:
                    if command == {"exit":True}:
                        save(answer,dict(closed=True))
                        time.sleep(.6)
                        return
                    try:
                        successor = Window(command)
                    except Exception:
                        log(traceback.format_exc())
                        save(answer,dict(error=True))
                        continue
                    previous, window = window, successor
                    try:
                        save(answer,dict(url=window.url))
                        time.sleep(.6)
                    finally:
                        previous.close()
                    last_attached = time.monotonic()
                    failures = 0
                now = time.monotonic()
                if now - previous_probe >= 3:
                    previous_probe = now
                    try:
                        if probe(window.port,window.token)["attached"]:
                            last_attached = now
                        failures = 0
                    except (OSError,ValueError,http.client.HTTPException):
                        failures += 1
                    if failures >= 5:
                        raise RuntimeError("本机服务连接中断。请重开编辑器。")
                    if now - last_attached > 90:
                        log("所有窗口已关闭，结束空闲服务")
                        return
                time.sleep(.15)
        finally:
            save(ACTIVE,{})
            window.close()


def waiting():
    import tkinter as tk
    from tkinter import ttk
    root = tk.Tk()
    root.title("SimpleCAD")
    root.resizable(False,False)
    root.geometry(f"420x124+{max(0,(root.winfo_screenwidth()-420)//2)}+{max(0,(root.winfo_screenheight()-124)//2)}")
    root.protocol("WM_DELETE_WINDOW", root.withdraw)
    label = ttk.Label(root, font=("Microsoft YaHei UI",11))
    label.pack(anchor="w",padx=24,pady=(24,14))
    progress = ttk.Progressbar(root, mode="indeterminate", length=370)
    progress.pack()
    progress.start(30)
    def step():
        if READY.is_set():
            root.destroy()
        else:
            label.config(text=f"{status}    {time.monotonic()-STARTED:.0f} 秒")
            root.after(250,step)
    step()
    root.mainloop()


if __name__ == "__main__":
    try:
        safe(W,True)
        safe(SESSION,True)
        safe(SESSION / "runs",True)
        ctypes.windll.user32.SetProcessDPIAware()
        progress = threading.Thread(target=waiting,daemon=True)
        progress.start()
        supervise()
    except Exception as error:
        READY.set()
        try:
            log(traceback.format_exc())
        finally:
            message = str(error) if type(error) is RuntimeError else "无法打开本地工程，请检查程序文件和隔离运行时。"
            ctypes.windll.user32.MessageBoxW(None,message+"\n启动记录见 "+str(SESSION / "startup.log"),"SimpleCAD",16)
    finally:
        READY.set()
