"""Page-bound, expiring, read-only suggestion sessions. No document or job writes."""
from dataclasses import dataclass
import threading
import time
from uuid import uuid4

from . import agent_intent, gateway, provider
from .bridge_agent import EditorAgent
from .bridge_policy import Registry
from .contract import digest, exact
from .studio import Conflict

@dataclass(frozen=True)
class ThreadState:
    binding: str
    words: tuple
    deadline: float


class Suggestions:
    def __init__(self):
        self.registry = Registry()
        self.seen = set()
        self.threads = {}
        self.active = {}

    def stop(self):
        for _, cancel in self.active.values():
            cancel.set()
        self.threads.clear()

    def reserve(self, identity):
        # A session is in-memory. On restart every scene binding also changes.
        if len(self.seen)>=8192:
            raise Conflict('本次试用的建议次数已满，请重开副本')
        self.seen.add(identity)

    def cancel(self, request_id, page):
        key = (page,request_id)
        call = self.active.get(key)
        if call:
            owner, cancel = call
            if owner!=page:
                raise Conflict('此建议属于另一页面')
            cancel.set()
        elif key not in self.seen:
            self.reserve(key)  # cancel arriving before dispatch
        return {'status':'cancelled','requestId':request_id}

    def request(self, service, route, body, page, token):
        if route=='assist/cancel':
            exact(body,'requestId')
            with service.lock:
                return self.cancel(token(body['requestId']),page)
        engine=body.get('engine') if isinstance(body,dict) else None
        if type(engine) is not str or engine not in self.registry.routes:
            raise ValueError('Codex 未授权，未发送要求。可直接填写尺寸并加入清单。')
        selected=self.registry.routes[engine]
        try:
            selected.check_body(body)
        except gateway.Failure as exc:
            raise ValueError(str(exc)) from None
        request_id = token(body['requestId'])
        key = (page,request_id)
        words = provider.text_field(body['text'])
        prior_id = body['conversation']
        if prior_id is not None:
            token(prior_id)
        binding = digest([page, engine, selected.live, selected.model, body['head'], body['pick']])
        cancel = threading.Event()
        with service.lock:
            if key in self.seen:
                raise Conflict('此建议请求已使用或已取消，请勿重放')
            if len(self.active)>=3:
                raise Conflict('助手正忙，请稍后重试')
            if any(owner==page and not stopped.is_set() for owner, stopped in self.active.values()):
                raise Conflict('请先取消本页待处理的建议')
            if getattr(service,'frozen',False):
                raise Conflict('当前副本已冻结，请先核对版本。')
            if service.writes:
                raise Conflict('正在确认版本，请稍后重新选择')
            target = service._pick(body)
            now = time.monotonic()
            self.threads = {k:s for k,s in self.threads.items() if now<s.deadline}
            prior = ()
            if prior_id is not None:
                state = self.threads.get(prior_id)
                if not state or state.binding!=binding:
                    raise Conflict('对话已失效，请重新选择或清空对话')
                prior = state.words
            nodes = service.official.scene.nodes
            repeated = sum(n.definition_id==target['definitionId'] for n in nodes)!=1
            shared = agent_intent.shared_risk(service.history.read(), service._hole_index, repeated)
            from simplecadapi.scene.render_mesh import solid_asset_bounds
            with service.native_lock:
                item = service.binding.occurrences[target['occurrenceKey']]
                bounds = solid_asset_bounds(item.body)
            self.reserve(key)
            self.threads.pop(prior_id,None)
            self.active[key] = (page,cancel)
        try:
            def before_send():
                # Auth may be slow. Bind the outgoing message to the current
                # selection again immediately before handing text to the CLI.
                with service.lock:
                    gateway.active(cancel)
                    if getattr(service,'frozen',False) or service.writes or service._pick(body)!=target:
                        cancel.set()
                        gateway.active(cancel)

            result = gateway.interpret([(words,target,shared)],list(prior),cancel,[],
                          adapter=EditorAgent(selected,before_send),
                          validate=lambda a,d: agent_intent.render(a,d,target,bounds))
            with service.lock:
                gateway.active(cancel)
                if getattr(service,'frozen',False) or service.writes or service._pick(body)!=target:
                    raise Conflict('模型或目标已变化，已放弃建议')
                while len(self.threads)>=128:
                    self.threads.pop(next(iter(self.threads)))
                next_id = uuid4().hex
                self.threads[next_id] = ThreadState(binding,(*prior,words)[-6:],time.monotonic()+900)
                return dict(result,engine=engine,requestId=request_id,conversation=next_id,
                            shared=shared,simulation=not selected.live,model=selected.model,
                            **({'delivery':'live'} if selected.live else {}))
        except gateway.Failure as exc:
            if cancel.is_set():
                raise Conflict('已取消此次建议') from None
            raise ValueError(str(exc)) from None
        finally:
            with service.lock:
                self.active.pop(key,None)
