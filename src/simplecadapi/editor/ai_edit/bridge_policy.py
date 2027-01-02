"""Deployment-owned assistant routing. Never derive a command, login, or grant from an HTTP request."""
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
import hashlib
import json
import os
import re
import sys
import time

from . import gateway
from .contract import decode, exact
from .transaction_files import guarded, pin_readonly_file

ROOT = Path(__file__).resolve().parents[5]
SCHEMA = Path(__file__).with_name('agent_reply.json')
POLICY = ROOT / 'assistant-policy.json'
PEER = ROOT / 'simulator' / 'peer.py'
SIM = ROOT / 'simulator' / 'cli.py'
MODELS = {'codex':'gpt-6.3-astra'}
PROFILE_KEYS = ('USERPROFILE','LOCALAPPDATA','APPDATA')
DATA_SCOPE = 'single-bore-dimensions-text-shared-prior6-v1'


def require(ok, message='助手部署身份不符，本次未授权'):
    if not ok:
        raise gateway.Failure(message)


@contextmanager
def installed(path):
    # Pin files through use. The independent launcher verifies identity.json
    # against the installed sources, web assets and sandbox SDK at startup.
    require(path.resolve(strict=True)==path and path.is_relative_to(ROOT))
    with guarded(path) as (_,data,info):
        inventory=json.loads((ROOT/'identity.json').read_bytes())
        require(info['sha']==inventory.get(path.relative_to(ROOT).as_posix()))
        yield data


@dataclass(frozen=True)
class Grant:
    engine:str
    path:Path
    sha256:str
    serial:str
    expires:int
    calls:int

    @classmethod
    def parse(cls,obj):
        exact(obj,'engine path sha256 serial expires calls scope')
        engine=obj['engine']
        require(type(engine) is str and engine in MODELS and obj['scope']==DATA_SCOPE)
        require(type(obj['serial']) is str and re.fullmatch('[0-9a-f]{32}',obj['serial']))
        require(type(obj['sha256']) is str and re.fullmatch('[0-9a-f]{64}',obj['sha256']))
        require(type(obj['calls']) is int and 1<=obj['calls']<=10000 and type(obj['expires']) is int)
        path=Path(obj['path'])
        require(path.drive.lower()=='c:' and path.is_absolute() and '..' not in path.parts
                and path.name.lower()==engine+'.exe' and not path.is_relative_to(ROOT))
        return cls(engine,path,obj['sha256'],obj['serial'],obj['expires'],obj['calls'])

    def current(self):
        require(time.time()<self.expires,'Codex 授权已过期，未发送要求。')

    def reserve(self,ledger):
        # Reserve BEFORE even starting the auth preflight. Charge an unknown
        # delivery to this grant too. Parallel starts and restarts cannot reuse it.
        self.current()
        require(ledger.resolve()==ledger)
        ledger.mkdir(exist_ok=True)
        require(ledger.resolve(strict=True)==ledger)
        for i in range(self.calls):
            try:
                with (ledger/f'{self.serial}-{i:05d}.used').open('xb') as f:
                    f.write(b'reserved\n')
                    f.flush()
                    os.fsync(f.fileno())
                return
            except FileExistsError:
                continue
        raise gateway.Failure('本次授权的建议次数已用完，未发送要求。')


@dataclass(frozen=True)
class Route:
    engine:str
    grant:Grant|None=None
    profile:tuple=()

    @property
    def live(self):
        return self.grant is not None

    @property
    def model(self):
        return MODELS[self.engine]

    def check_body(self,body):
        fields='head pick text engine conversation requestId'
        exact(body,fields+(' delivery' if self.live else ''))
        require(body['engine']==self.engine)
        if self.live:
            require(body['delivery']=='live','助手模式已变化，请刷新页面。')
            self.grant.current()

    @contextmanager
    def command(self):
        if self.live:
            g=self.grant
            require(self.engine==g.engine and g.path.resolve(strict=True)==g.path)
            with pin_readonly_file(g.path):
                with g.path.open('rb') as f:
                    require(hashlib.file_digest(f,'sha256').hexdigest()==g.sha256,'助手版本已变化，请重新核对授权。')
                g.reserve(ROOT/'assistant-usage')
                yield [str(g.path)]
        else:
            with installed(PEER), installed(SIM):
                yield [sys.executable,'-BSI','-X','utf8',str(PEER),self.engine]

    def environment(self,temp):
        env=dict(SystemRoot=os.environ['SystemRoot'],TEMP=str(temp),TMP=str(temp),DO_NOT_TRACK='1')
        if self.live:
            require(len(self.profile)==len(PROFILE_KEYS))
            env.update(zip(PROFILE_KEYS,self.profile))
        return env


class Registry:
    """The installed trial is local-only. No prior grants or client profiles are imported.

    Only the offline test launcher with the explicit opt-in and verified
    simulator files can advertise the Codex protocol fixture. A real route
    requires a separately authorized deployment with a fresh grant source.
    """
    def __init__(self):
        self.routes = {}
        if os.environ.get('SCA_CODEX_FIXTURE') == '1':
            with installed(PEER), installed(SIM):
                self.routes['codex'] = Route('codex')

    def capabilities(self):
        return dict(simulation=bool(self.routes), engines=list(self.routes),
                    providers={key:dict(mode='fixture', model=row.model)
                               for key,row in self.routes.items()})
