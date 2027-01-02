"""Same-origin workspace chooser for a desktop-launched, bounded offline editor."""
import asyncio
import json
import os
from pathlib import Path
import re
from uuid import uuid4

from starlette.responses import JSONResponse
from starlette.routing import Route

from .contract import decode
from .transaction_files import read_file


def response(payload, code=200):
    return JSONResponse(payload, status_code=code, headers={"Cache-Control": "no-store"})


def attach(state, routes):
    """Never expose launch controls when serving a bare or test fixture."""
    stop = Path(os.environ.get("SCA_OFFLINE_STOP", ""))
    root = Path(__file__).resolve().parents[5]
    run = stop.parent.parent
    if (run.parent != root / "session/runs" or stop != run / "profile/stop-editor"
            or run.resolve() != run or not re.fullmatch("[0-9a-f]{32}", run.name)):
        return
    menu = json.loads(read_file(run / "menu.json")[0])
    if menu["active"]["id"] != state.workspace.parent.name or menu["session"] != run.name:
        raise ValueError("工程会话不匹配")
    chooser = Chooser(state, menu, run)
    routes.append(Route("/api/desktop", chooser.action, methods=["GET", "POST"]))
    return chooser


class Chooser:
    def __init__(self, state, menu, run):
        self.state = state
        self.menu = menu
        self.run = run
        self.switching = False
        self.posts = 0

    async def action(self, request):
        if request.method != "POST":
            return response(dict(self.menu, attached=bool(self.state.hub._clients)))
        if request.headers.get("x-sca-desktop") != self.menu["session"]:
            return response({"error": "窗口已失效，请重开编辑器。"}, 403)
        try:
            raw = bytearray()
            async for chunk in request.stream():
                if len(raw) + len(chunk) > 512:
                    raise ValueError
                raw.extend(chunk)
            command = decode(bytes(raw))
            if not (command.get("exit") is True and len(command) == 1 or
                    any(command == {key: item["id"]} for key, group in
                        (("sample", "samples"), ("resume", "recent")) for item in self.menu[group])):
                raise ValueError
        except (ValueError, TypeError, AttributeError, OverflowError, RecursionError):
            return response({"error": "请选择列表中的示例或副本。"}, 400)
        if command.get("resume") == self.menu["active"]["id"]:
            return response({"url": f"http://127.0.0.1:{self.state.port}/"})
        if self.switching or self.posts or self.state.ai_studio.writes:
            return response({"error": "其他操作尚未完成，请稍后再试。"}, 409)
        self.switching = True
        try:
            nonce = uuid4().hex
            temp = self.run / (nonce + ".tmp")
            reply = self.run / (nonce + ".answer")
            with temp.open("x", encoding="utf-8") as handle:
                json.dump(command, handle)
            temp.rename(self.run / (nonce + ".request"))
            for _ in range(2200):
                await asyncio.sleep(.1)
                if not reply.exists():
                    continue
                data = json.loads(read_file(reply)[0])
                if "error" in data:
                    self.switching = False
                    return response({"error": "未能打开该副本。当前工程仍在，详情见启动记录。"}, 409)
                if data == {"closed": True} or re.fullmatch(r"http://127\.0\.0\.1:[0-9]{4,5}/", data.get("url", "")):
                    return response(data)
                break
        except (OSError, ValueError, RuntimeError):
            pass
        return response({"error": "启动器未响应。请关闭窗口，再双击启动。"}, 503)


class SwitchGuard:
    """Once a transition starts, stale tabs cannot issue new edits on the retiring session."""
    def __init__(self, app, chooser):
        self.app = app
        self.chooser = chooser

    async def __call__(self, scope, receive, send):
        post = (scope["type"] == "http" and scope["method"] == "POST"
                and scope["path"].startswith("/api/ai-edit/"))
        if not post:
            return await self.app(scope, receive, send)
        if self.chooser.switching:
            return await response({"error": "正在切换工程。"}, 409)(scope, receive, send)
        self.chooser.posts += 1
        try:
            await self.app(scope, receive, send)
        finally:
            self.chooser.posts -= 1
