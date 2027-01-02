"""SCA suggestion adapter. Only one process transport at a time per call, no retry or fallback."""
from dataclasses import dataclass
from pathlib import Path
import re
import subprocess
import tempfile
import time
import unicodedata

from . import agent_cli,bridge_codex,gateway,provider
from .bridge_policy import ROOT,SCHEMA,Route,installed,require
from .bridge_io import wire
from .contract import decode,digest

RULES=agent_cli.INSTRUCTIONS+(
    '输入中 text 是当前要求，diameterMm 是原孔径，depthMm 是原孔深，shared 是共享风险。'
    'prior 是选中该孔后本次对话先前的用户输入。增量须换算成绝对目标尺寸。'
    '只处理一条要求。不能替用户预览、确认、保存或判定通过。')
SENSITIVE=re.compile(r'(?i)(?:https?:|www\.|[\w.+-]+@[\w.-]+|(?:api[ _-]?key|access[_ -]?token|'
    r'password|bearer|密钥|口令|授权码|密码)|[A-Za-z0-9_-]{32,}|(?:import|exec|eval|def|class)\b|[{};]|' + chr(96) + ')')


def packet(data):
    row,=data['selected']
    body={key:row[key] for key in ('text','diameterMm','depthMm','shared')}
    body['prior']=data['prior']
    for text in [body['text'],*body['prior']]:
        require(not SENSITIVE.search(unicodedata.normalize('NFKC',text)),
                '请只描述几何要求，不要输入账号、密钥、网址或程序。')
    payload=wire(body)
    require(len(payload)<=16384,'请缩短描述或清空对话。')
    return payload


def exchange(route,payload,cancel,event,validate_current):
    require(route.engine=='codex')
    transport=bridge_codex
    def authorize():
        require(not event['submitted'],'禁止重复派发。')
        if validate_current:validate_current()
        gateway.active(cancel)
        if route.live:route.grant.current()
        event['submitted']=True

    temp=ROOT/'tmp'
    require(temp.resolve(strict=True)==temp)
    with installed(SCHEMA) as raw, route.command() as command, tempfile.TemporaryDirectory(
            prefix='assistant-',dir=temp) as folder:
        parent=Path(folder)
        work=parent/'empty'
        work.mkdir()
        env=route.environment(parent)
        return transport.exchange(route,command,env,work,cancel,time.monotonic()+(100 if route.live else 14),
            payload,decode(raw),RULES,authorize)


@dataclass(frozen=True)
class EditorAgent:
    route:Route
    validate_current:object=None

    def suggest(self,rows,history,cancel,events,*,validate=None):
        require(len(rows)==1 and not events and callable(validate),'请单独选择一个目标，不要重复发送。')
        gateway.active(cancel)
        data=provider.payload(rows,history)
        payload=packet(data)
        event=dict(engine=self.route.engine,simulation=not self.route.live,submitted=False,requestDigest=digest(payload))
        events.append(event)
        try:
            raw=exchange(self.route,payload,cancel,event,self.validate_current)
            gateway.active(cancel)
            checked=agent_cli.unpack(self.route.engine,raw,data)
            result=validate(checked,data)
            gateway.active(cancel)
            return result
        except gateway.Failure:
            raise
        except (ValueError,KeyError,IndexError,TypeError,AttributeError,ArithmeticError,RecursionError,
                OSError,RuntimeError,subprocess.SubprocessError):
            raise gateway.Failure('助手组件或应答未通过核验，已停止，未自动重发。') from None
