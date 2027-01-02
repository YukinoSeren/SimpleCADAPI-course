"""Bounded stdio for a fresh, non-interactive process. Never interpret CLI diagnostics as a proposal."""
from contextlib import contextmanager
import json
import queue
import subprocess
import threading
import time

from . import gateway
from .bridge_policy import require


def wire(data):
    return json.dumps(data,allow_nan=False,ensure_ascii=False,separators=(',',':')).encode('utf8')


def parse(line):
    def unique(pairs):
        require(len(dict(pairs))==len(pairs),'助手返回了重复字段。')
        return dict(pairs)
    def bad(value):
        raise ValueError('nonfinite')
    obj=json.loads(line.decode('utf8'),object_pairs_hook=unique,parse_constant=bad)
    require(type(obj) is dict,'助手返回格式错误。')
    return obj


class Channel:
    def __init__(self,process,cancel,until):
        self.process=process
        self.cancel=cancel
        self.until=until
        self.lines=queue.Queue(maxsize=256)
        self.failed=threading.Event()
        self.reader=threading.Thread(target=self._read,daemon=True)
        self.reader.start()

    def _read(self):
        budget=4<<20
        try:
            while True:
                line=self.process.stdout.readline(1048577)
                budget-=len(line)
                if len(line)>1048576 or budget<0:
                    self.failed.set()
                    return
                self.lines.put_nowait(line)
                if not line:return
        except (OSError,ValueError,queue.Full):
            self.failed.set()

    def check(self):
        gateway.active(self.cancel)
        require(not self.failed.is_set(),'助手输出超限或传输失败，已停止。')
        require(time.monotonic()<self.until,'助手响应超时，未自动重发。')

    def send(self,payload,*,finish=False):
        self.check()
        require(len(payload)<=65536,'助手输入过长。')
        done=threading.Event()
        def send():
            try:
                if not self.cancel.is_set():
                    self.process.stdin.write(payload)
                    self.process.stdin.flush()
                    if finish:self.process.stdin.close()
            except (OSError,ValueError):
                self.failed.set()
            finally:
                done.set()
        threading.Thread(target=send,daemon=True).start()
        while not done.wait(.03):self.check()
        self.check()

    def receive(self):
        while True:
            self.check()
            try:
                line=self.lines.get(timeout=.04)
            except queue.Empty:
                continue
            self.check()
            require(bool(line),'助手提前退出。请检查客户端版本和登录状态。')
            return parse(line)

    def once(self,payload):
        # Claude's print mode can format JSON across multiple lines. Decode one
        # complete document only after EOF and a successful process exit.
        self.send(payload,finish=True)
        data=bytearray()
        while True:
            self.check()
            try:line=self.lines.get(timeout=.04)
            except queue.Empty:continue
            if not line:break
            data.extend(line)
            require(len(data)<=65536,'助手结果过长，已丢弃。')
        while self.process.poll() is None:
            self.check()
            self.cancel.wait(.02)
        self.check()
        require(self.process.returncode==0,'客户端未成功完成，请检查登录及版本。')
        return parse(data)


@contextmanager
def opened(argv,env,work,cancel,until):
    gateway.active(cancel)
    require(time.monotonic()<until,'请求已超时。')
    require(work==work.resolve(strict=True) and not any(work.iterdir()),'助手工作目录必须为空。')
    proc=subprocess.Popen(argv,cwd=work,env=env,shell=False,close_fds=True,
        stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW)
    pipe=None
    try:
        pipe=Channel(proc,cancel,until)
        yield pipe
    finally:
        # Kill before closing a potentially full pipe to avoid waiting for a
        # blocked writer. Never resend after an interrupted exchange.
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=4)
        if pipe:pipe.reader.join(timeout=1)
        for stream in (proc.stdin,proc.stdout):
            try:stream.close()
            except (OSError,ValueError):pass
