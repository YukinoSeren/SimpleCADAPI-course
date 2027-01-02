"""Native sessions for the existing editor. The offline fixture has no host notebook executor."""
from __future__ import annotations
import asyncio
import json
from pathlib import Path
import threading
import time
import uuid
from contextvars import ContextVar

BOARD = ContextVar('ai_edit_board',default='')
PAGE = ContextVar('ai_edit_page',default='')

from starlette.responses import JSONResponse, Response
from starlette.routing import Route
from ..measure import measure_preview, query_measurements
from ..section_query import section_preview, query_section
from .contract import decode, digest
from .native import SESSION
from . import isolation, native_gate

API = '/api/ai-edit/v1'
WORKER = Path(__file__).with_name('worker.py')


def snapshot_packet(files,entry,cancel,stats):
    """Opaque worker output. Only native_gate may admit these packets to the host."""
    result = isolation.run(WORKER,dict(op='snapshot',entry=entry),files=files,cancel=cancel,stats=stats)
    if 'failure' in result:
        raise ValueError(result['failure'])
    if 'rebuildSeconds' in result:
        stats['rebuildSeconds']=result.pop('rebuildSeconds')
    manifest=result['revision']['manifest']
    frozen={p['path']:p['sha256'] for p in manifest['files']}
    if (len(frozen)!=len(manifest['files']) or entry!=manifest['notebook']
            or frozen!={p:digest(b) for p,b in files.items() if p.endswith('.py')}):
        raise ValueError('工作区输入与声明不一致')
    from .saved_input import verify_packet
    verify_packet(result['parameters'],files,entry)
    return result


def rebuild(files,entry,cancel=None,stats=None,*,comparison=None,folder=None):
    stats={} if stats is None else stats
    result = snapshot_packet(files,entry,cancel,stats)
    return native_gate.inspect(result,cancel,stats.setdefault('native',{}),
                               comparison=comparison,folder=folder)


def build(files,entry,cancel=None,stats=None):
    return rebuild(files,entry,cancel,stats)[0]


class Conflict(ValueError):
    pass


class LoopbackOnly:
    """Guard the whole local editor, including WebSocket hello and preview bytes."""
    def __init__(self,app,port,inspection=False):
        self.inspection=inspection
        self.app=app
        self.host=f'127.0.0.1:{port}'.encode()

    async def __call__(self,scope,receive,send):
        if scope['type'] in ('http','websocket'):
            headers=scope['headers']
            hosts=[v for k,v in headers if k.lower()==b'host']
            origins=[v for k,v in headers if k.lower()==b'origin']
            expected=[b'http://'+self.host]
            required=scope['type']=='websocket' or scope.get('method')=='POST'
            foreign=any(k==b'sec-fetch-site' and v==b'cross-site' for k,v in headers)
            if self.inspection and scope.get('path','').startswith('/api/ai-edit/'):
                if scope['type']=='websocket':await send({'type':'websocket.close','code':1008})
                else:await Response('Inspection only',status_code=403)(scope,receive,send)
                return
            if hosts!=[self.host] or foreign or ((required or origins) and origins!=expected):
                if scope['type']=='websocket':
                    await send({'type':'websocket.close','code':1008})
                else:
                    await Response('Local editor only',status_code=403)(scope,receive,send)
                return
        await self.app(scope,receive,send)


class Studio:
    def __init__(self,state):
        self.state=state
        self.lock=threading.RLock()
        self.native_lock=threading.Lock()
        self.pending=threading.BoundedSemaphore(32)
        self.query_slot=asyncio.Lock()
        self.pairs={}
        self.official=None
        self.binding=None
        self.notice=None

    def publish(self,model):
        state=self.state
        with self.lock, state.publish.lock:
            if self.official is None:
                state.publish.activate(state._notebook_key(state.notebook))
                state.publish.adopt_kernel(has_model=False)
            pending=state.publish.begin()
            if pending is None: raise Conflict('无有效模型会话')
            frame=state.accept_publish(pending,model.wire,None,'offline')
            live=frame['state']
            self.binding=model.bind(live['binding_id'],live)
            self.official=model
            self._indexed_binding=None
            self._hole_index=None
            if not state.confirm_binding(self.binding.binding_id):
                raise Conflict('服务器未接受新模型')

    def add_pair(self,model,review):
        with self.lock:
            token=uuid.uuid4().hex
            current=self.state.publish.current.to_wire()
            if not current['binding_id'] or current['binding_status']!='ready':
                raise Conflict('等待完整绑定')
            before=self.official
            def placement(n):
                return (n.node_id,n.occurrence_key,n.definition_id,*map(tuple,(n.placement.origin,n.placement.x_axis,n.placement.y_axis)))
            if list(map(placement,before.scene.nodes))!=list(map(placement,model.scene.nodes)):
                raise Conflict('实例或放置变化，不可继承视图')
            pair={'base':current['binding_id'],'expires':time.monotonic()+1800,'sides':{},'review':review}
            for side,target in [('A',before),('B',model)]:
                key=f'ai-{token}-{side}'
                shown={**current,'binding_id':key,'model_publish_id':current['model_publish_id']+(1 if side=='A' else 2)}
                pair['sides'][side]=(target,target.bind(key,shown),shown)
            self.pairs[token]=pair
            return token

    def pair(self,token):
        item=self.pairs.get(token)
        if not item or item['expires']<time.monotonic() or item['base']!=self.binding.binding_id:
            raise Conflict('预览已过期，请重新定位')
        if 'owner' in item and item['owner']!=PAGE.get():
            raise Conflict('预览属于另一页面')
        return item

    def capabilities(self):
        return {'mode':'offline','ready':self.binding is not None,'notice':self.notice}

    def command(self,route,body):
        if route=='capabilities': return self.capabilities()
        raise ValueError('未知操作')

    def handle(self,route,body):
        if route.startswith('previews/') and not route.endswith('/apply'):
            _,token,side=route.split('/',2)
            pair=self.pair(token)
            if side in ('A','B'):
                target,_,shown=pair['sides'][side]
                pair.setdefault('loaded',set()).add(side)
                return Response(target.wire,media_type='application/octet-stream',headers={
                    'X-Sca-Preview-State':json.dumps(shown,ensure_ascii=True,separators=(',',':')),
                    'X-Scene-Digest':target.digest,'Cache-Control':'no-store',
                    'X-Review-Nonce':pair.get('nonce','') if side=='B' else ''})
            if side=='review':
                return pair['review']
        return self.command(route,body)

    async def query(self,request):
        from ..server import QueryOutcome
        PAGE.set(request.headers.get('x-sca-page',''))
        raw=bytearray()
        async for chunk in request.stream():
            if len(raw)+len(chunk)>65536:
                return JSONResponse(dict(ok=False,error_code='query_too_large'),status_code=413)
            raw.extend(chunk)
        try:
            body=decode(bytes(raw))
        except (ValueError,OverflowError):
            return JSONResponse(dict(ok=False,error_code='invalid_query'),status_code=422)
        params=request.path_params
        token=params.get('preview')
        side=params.get('side')
        kind=request.url.path.rsplit('/',1)[-1]
        def resolver():
            if token:
                return self.pair(token)['sides'][side][1]
            return self.binding

        async def serve(req):
            def solve():
                try:
                    chosen=resolver()
                    if not chosen or chosen.binding_id!=req['binding_id'] or any(
                            req.get(k)!=chosen.identity.get(k) for k in SESSION):
                        raise Conflict('身份过期')
                    with self.native_lock:
                        answer=(measure_preview if kind=='measure' else section_preview)(req,native_binding=chosen)
                    if resolver() is not chosen: raise Conflict('查询已失效')
                    return QueryOutcome(answer=answer)
                except (KeyError,Conflict):
                    return QueryOutcome(error_code='stale_model',message='该侧已失效',status=409)
            # A pointer drag can issue many superseded requests in one frame.
            # Only one thread may work on the native query. Drop disconnected
            # clients before scheduling and keep error replies in the wire schema.
            if not self.pending.acquire(blocking=False):
                return QueryOutcome(error_code='not_ready',message='查询繁忙，请稍后重试',status=409)
            try:
                async with self.query_slot:
                    if await request.is_disconnected():
                        return QueryOutcome(error_code='stale_model',message='查询已取消',status=409)
                    return await asyncio.to_thread(solve)
            finally:
                self.pending.release()
        status,answer=await (query_measurements if kind=='measure' else query_section)(body,serve)
        return JSONResponse(answer,status_code=status)

    async def revision(self,request):
        raw=bytearray()
        async for chunk in request.stream():
            if len(raw)+len(chunk)>65536:
                return JSONResponse(dict(ok=False,error_code='query_too_large'),status_code=413)
            raw.extend(chunk)
        try:
            body=decode(bytes(raw))
        except (ValueError,OverflowError):
            return JSONResponse(dict(ok=False,error_code='invalid_query'),status_code=422)
        keys=(*SESSION,'binding_id','request_id')
        if not self.binding or self.state.query_refusal(body) or type(body.get('request_id')) is not int:
            return JSONResponse(dict(ok=False,error_code='stale_model',message='请重载'),status_code=409)
        return JSONResponse({**{k:body[k] for k in keys},'ok':True,
                            'notebook':self.state.notebook.name,'model_revision':self.official.revision})

    async def endpoint(self,request):
        try:
            PAGE.set(request.headers.get('x-sca-page',''))
            BOARD.set(request.headers.get('x-sca-board',''))
            route=request.path_params['action']
            if request.method=='POST':
                if request.headers.get('origin')!=f'http://127.0.0.1:{self.state.port}' or request.headers.get('x-sca-ai')!='1':
                    return JSONResponse({'error':'仅允许本机编辑器操作'},status_code=403)
                raw=bytearray()
                async for chunk in request.stream():
                    if len(raw)+len(chunk)>65536: raise ValueError('请求过大')
                    raw.extend(chunk)
                body=decode(bytes(raw))
            else:
                if not (route in ('capabilities','versions','drafts','board','notes') or route.startswith('jobs/') and route.count('/')==1 or
                        route.startswith('previews/') and route.rsplit('/',1)[-1] in ('review','A','B')):
                    return JSONResponse({'error':'需要显式操作'},status_code=405)
                body={}
            reply=await asyncio.to_thread(self.handle,route,body)
            return reply if isinstance(reply,Response) else JSONResponse(reply,headers={'Cache-Control':'no-store'})
        except Exception as exc:
            status=409 if isinstance(exc,Conflict) else 422
            message=str(exc) if isinstance(exc,(ValueError,RuntimeError)) else type(exc).__name__
            return JSONResponse({'error':message[:350],'code':type(exc).__name__},status_code=status)

    def routes(self,original):
        # Only read-only discovery and the existing WebSocket view. No original Python
        # re-execution, editor writes, open-file or publish endpoints in this isolated session.
        extra=[Route(API+'/previews/{preview}/{side}/'+p,self.query,methods=['POST']) for p in ('measure','section/contours')]
        extra.extend(Route('/api/'+p,self.query,methods=['POST']) for p in ('measure','section/contours'))
        extra.extend([Route('/api/model/revision',self.revision,methods=['POST']),
                      Route(API+'/{action:path}',self.endpoint,methods=['GET','POST'])])
        safe={'/api/preview/latest','/api/preview/state','/api/health','/api/workspace',
              '/api/features','/api/features/specs','/api/sdk','/api/studio/selected'}
        return extra+[r for r in original if r.path=='/ws' or (r.path in safe and 'GET' in r.methods)]
