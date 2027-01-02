"""Opt-in, loopback only. The launcher exposes disposable fixtures, never arbitrary editor roots."""
import json
import os
from pathlib import Path
import re
import threading
from uuid import uuid4

from . import acceptance, presentation, reconciliation
from .contract import check_pick, digest, exact, intent
from . import batch_store, dimensions, feature_summary, version_notes
from .agent_session import Suggestions
from .studio import BOARD, PAGE, Studio, Conflict, build
from .tasks import Job, save
from .transaction import History, HistoryBusy
from .transaction_files import check_directory, FIXTURES, read_file


PREVIEWS = ('restore/preview','undo/preview','redo/preview')


def token(value):
    if not isinstance(value,str) or not re.fullmatch('[a-f0-9]{32}',value):
        raise Conflict('缺少本页操作身份')
    return value


def signature_for(route, body):
    if route=='batches/submit' or route=='submit' and BOARD.get():
        return digest([route,body,digest(token(BOARD.get()))])
    return digest([route,body])


class OfflineEditor(Studio):
    frozen_status = "只读核查 · 写入已停止"
    read_only_message = "离线预览为只读"

    def __init__(self,state):
        # Direct construction must enforce the same host limits as the CLI.
        from .host_budget import install
        install()
        super().__init__(state)
        self.suggestions=Suggestions()
        self.queue=threading.Lock()
        self.jobs={}
        self.actions={}
        self.writes={}
        self.retracted=set()
        self.drafts={}
        root=state.workspace
        check_directory(root)
        if (str(root)!=os.environ.get('SCA_OFFLINE_FIXTURE') or root.parent.parent!=FIXTURES
                or root.name!='model' or state.notebook.parent!=root):
            raise Conflict('仅限独立副本的专用工作样件')
        self.entry=state.notebook.name
        seed=json.loads(os.environ['SCA_OFFLINE_SEED'])
        self.store=root.parent/'history'
        self.context={'entry':self.entry,'policy':'single-file-l2-1','seed':seed}
        try:
            self._open(root,seed)
        except Conflict as exc:
            self.freeze('启动复核未通过，'+str(exc)[:160]+'。')
        except Exception as exc:
            self.freeze('启动复核未通过（'+type(exc).__name__+'），请核对历史、文件和运行环境。')

    def freeze(self,message):
        with self.lock:
            if hasattr(self,'suggestions'): self.suggestions.stop()
            self.frozen=True
            self.notice=message
            self.pairs.clear()
            for job in self.jobs.values():
                job.receipt=None

    def diagnostic(self):
        report=History.diagnose(self.state.workspace,self.store,list(self.context['seed']),context=self.context)
        report['issues'].insert(0,self.notice)
        report['recoveryRequired']=True
        return report

    def _open(self,root,seed):
        self.history=History(root,self.store,list(seed),context=self.context)
        if History.diagnose(root,self.store,list(seed),context=self.context)['recoveryRequired']:
            raise Conflict('历史完整性核查未通过')
        if {k:digest(v) for k,v in self.history.read('V0').items()}!=seed:
            raise Conflict('初始样件与独立副本不一致')
        self.head=self.history.head()
        stats={}
        current_files=self.history.read()
        # Surface a static dependency problem before starting any notebook.
        from .saved_input import argument,read,sidecar
        for key in current_files:
            if key.endswith('.params.json') and key!=sidecar(self.entry):
                child=key.removesuffix('.params.json')+'.py'
                if child not in current_files:raise Conflict('缺少已声明的装配子件 '+child)
                try:
                    name,=read(current_files[key])
                    argument(current_files[self.entry],child,name)
                except (ValueError,SyntaxError) as exc:
                    raise Conflict('子件依赖未核实。'+str(exc)[:120]) from exc
        model=build(current_files,self.entry,stats=stats)
        boot=self.store/'baseline.json'
        if not boot.exists():
            if self.head['versionId']!='V0': raise Conflict('缺失初始环境记录')
            save(boot,dict(revision=model.revision['model_revision'],software=model.software,parameters=model.parameters))
        self.initial=json.loads(boot.read_text('utf8'))
        self.initial['dimensions']=feature_summary.initial_dimensions(self.history.read('V0'),self.entry,self.initial['parameters'])
        if self.initial['software']!=model.software:
            raise Conflict('SDK 或软件环境与历史记录不一致')
        at_head=self.initial['parameters'] if self.head['versionId']=='V0' else next(
            n['metadata'].get('parameters',self.initial['parameters']) for n in self.history.versions()
            if n['versionId']==self.head['versionId'])
        if at_head!=model.parameters:
            raise Conflict('有效参数与历史记录不一致')
        if self.version_revision(self.head['versionId'])!=model.revision['model_revision']:
            raise Conflict('冷启动模型修订与历史记录不一致')
        self.current()
        save(self.store/'reload.json',dict(head=self.head,revision=model.revision,stats=stats,digest=model.digest))
        self.publish(model)

    def version_revision(self,version):
        if version=='V0': return self.initial['revision']
        for node in self.history.versions():
            if node['versionId']==version:
                return node['metadata']['revision']
        raise Conflict('版本不存在')

    def current(self):
        if getattr(self,'frozen',False): raise Conflict(self.notice)
        head=self.history.head()
        if head!=self.head: raise Conflict('另一个编辑器已更新，请重新打开样件')
        return head

    def _pick(self,body):
        if body['head']!=self.current(): raise Conflict('版本已更新')
        pick=check_pick(body['pick'])
        if pick['bindingId']!=self.binding.binding_id: raise Conflict('命中属于旧模型')
        with self.native_lock:
            # Only an index of the immutable currently displayed scene. Never a
            # task, proposal or acceptance result. Validate every hit on every call.
            from .geometry.holes import resolve_indexed
            if getattr(self,'_indexed_binding',None) is not self.binding:
                self._hole_index=acceptance.blind_holes(self.binding)
                self._indexed_binding=self.binding
            target=resolve_indexed(self.binding,pick,self._hole_index)
        return target

    def _submit(self,owner,body,route='submit'):
        request=body.copy()
        key=token(request.pop('key'))
        if route=='batches/submit':
            request={'batch':batch_store.freeze(self, digest(token(BOARD.get())), body)}
        elif route=='submit' and 'id' in body:
            request=batch_store.freeze_single(self, digest(token(BOARD.get())), body)
        elif route in PREVIEWS:
            action=route.split('/')[0]
            request={'restore':request['version'],'historyAction':action}
            if not isinstance(request['restore'],str) or not re.fullmatch(r'V(?:0|[1-9][0-9]{0,5})',request['restore']):
                raise ValueError('版本号无效')
            if body['head']!=self.current(): raise Conflict('恢复基线不符')
            if action in ('undo','redo'):
                _,undo,redo,_=self.history.catalogue(self.head)
                if request['restore']!=(undo if action=='undo' else redo):
                    raise Conflict('待恢复版本已变化')
            self.version_revision(request['restore'])
        else:
            target=self._pick(body)
            request['intent']=dimensions.parse(request.pop('text'),target)
            if BOARD.get():
                item=dimensions.archive(body['text'],target,body['pick'],self.head,request['intent'])
                request['immediate']=dict(board=digest(token(BOARD.get())),items=[item],revision=1)
        job=Job(self,owner,request)
        # Persist the correlation before a worker can start. Losing the response
        # or the process must never turn this delivery into a second execution.
        try:
            if self.history.lookup_request(digest([owner,key]),reserve={
                    'id':job.id,'signature':signature_for(route,body)}) is not None:
                raise Conflict('请求已由另一会话受理或撤回，请核对结果')
        except Exception:
            job.cancel()
            raise
        self.jobs[job.id]=job
        job.thread=threading.Thread(target=job.run,daemon=True,name='offline-'+key[:8])
        try:
            job.thread.start()
        except Exception:
            self.jobs.pop(job.id,None)
            job.cancel()
            raise
        return job.summary()

    def _draft(self,route,body):
        if route=='drafts/save':
            exact(body,'text pick head')
            self._pick(body)
            if not isinstance(body['text'],str) or len(body['text'])>300: raise ValueError('草稿过长')
        with self.history.edit_drafts(self.head):
            file=self.store/'drafts.json'
            drafts={v['id']:v for v in json.loads(read_file(file)[0])} if file.exists() else {}
            if route=='drafts': return {'items':list(drafts.values())}
            if route=='drafts/remove':
                exact(body,'id')
                drafts.pop(token(body['id']),None)
                result={'items':list(drafts.values())}
            else:
                result={**body,'id':uuid4().hex}
                drafts[result['id']]=result
            save(file,list(drafts.values()))
            return result

    def pair(self, token):
        # The page fetches A, B and the report concurrently. Do not race
        # three short exclusive Win32 history reads in the same service.
        with self.lock:
            pair=super().pair(token)
            job=pair.get('job')
            if job and (job.request.get('batch') or job.request.get('immediate',{}).get('queued')):
                job.check()
            return pair

    def handle(self, route, body):
        if route.startswith('previews/') and route.rsplit('/',1)[-1] in ('A','B','review'):
            with self.lock:
                return super().handle(route,body)
        return super().handle(route,body)

    def _action(self,route,body,owner):
        if route in ('notes','notes/save'):
            return version_notes.handle(self,digest(token(BOARD.get())),body,route=='notes/save')
        if route in ('board','board/edit'):
            key=digest(token(BOARD.get()))
            if route=='board':
                exact(body,'')
                return batch_store.view(self,key)
            return batch_store.edit(self,key,body)
        if route=='batches/submit':
            return self._submit(owner,body,route)
        if route=='submit':
            exact(body,'head key id revision' if 'id' in body else 'pick text head key')
            return self._submit(owner,body)
        if route in PREVIEWS:
            exact(body,'version head key')
            return self._submit(owner,body,route)
        if route in ('drafts','drafts/remove','drafts/save'):
            return self._draft(route,body)
        if route=='targets/resolve':
            exact(body,'head pick')
            # Presentation hints stay outside the bound target used for
            # preview, persistence and acceptance. Never infer a side from an ID.
            target=self._pick(body)
            peers=[h for h in self._hole_index if h['occurrenceKey']==target['occurrenceKey']
                   and h['wallToken']!=target['wallToken']]
            from .agent_intent import shared_risk
            repeated=sum(n.definition_id==target['definitionId'] for n in self.official.scene.nodes)!=1
            return dict(target,peerEntryMm=peers[0]['entryMm'] if len(peers)==1 else None,
                        sharedRisk=shared_risk(self.history.read(), self._hole_index, repeated))
        parts=route.split('/')
        if parts[0]=='jobs' and len(parts) in (2,3):
            job=self.jobs.get(parts[1])
            if not job or job.owner!=owner: raise Conflict('任务不属于本页')
            if len(parts)==2: return job.summary()
            if parts[2]=='reopen':
                exact(body,'')
                return job.reopen()
            if parts[2]=='cancel':
                exact(body,'')
                return job.cancel()
        if parts[0]=='previews' and len(parts)==3:
            pair=self.pair(parts[1])
            if parts[2]=='review-receipt':
                return pair['job'].attest(pair,body)
            if parts[2] in ('begin-view','presented'):
                return presentation.update(pair['job'],pair,parts[2],body)
        raise ValueError('未支持的请求')

    def _prior(self,identity,*,signature=None,cancel=False):
        if not hasattr(self,'store'): return None
        if not hasattr(self,'history'): raise Conflict('事务状态尚未核实')
        prior=self.history.lookup_request(digest(list(identity)),reserve={'cancelled':True} if cancel else None)
        if prior is None: return None
        if prior.get('cancelled'):
            if signature is not None: raise Conflict('此请求已撤回')
            return {'status':'cancelled','message':'请求已撤回'}
        if signature is not None and prior.get('signature')!=signature:
            raise Conflict('幂等键已用于其他请求')
        if 'version' in prior:
            version=prior['version']
            label='已切换到版本 ' if prior.get('movement') else '已建立版本 '
            return dict(id=prior['id'],status='applied',message=label+version['versionId'],
                        preview=None,sequence=prior['sequence'],version=version)
        _,_,_,moves=self.history.catalogue(self.head)
        return reconciliation.prior_task(self.store,prior['id'],moves)

    def _request(self,route,body,owner):
        exact(body,'key')
        identity=(owner,token(body['key']))
        pending=getattr(self,'writes',{}).get(identity)
        if pending:
            job=pending[1]
            return job.cancel() if route=='requests/cancel' else job.summary()
        if identity in self.actions:
            reply=self.actions[identity][1]
            job=self.jobs.get(reply.get('id'))
            if not job or job.owner!=owner: raise Conflict('无对应任务')
            return job.cancel() if route=='requests/cancel' else job.summary()
        if getattr(self,'frozen',False):
            raise Conflict(self.notice)
        prior=self._prior(identity,cancel=route=='requests/cancel')
        if prior is not None: return prior
        # May precede dispatch. Under the same lock a late submit can never start.
        if route=='requests/cancel':
            self.retracted.add(identity)
        if identity in self.retracted:
            return {'status':'cancelled','message':'请求已撤回'}
        return {'status':'unknown','message':'尚未收到该请求'}

    def _catalogue(self,route):
        if not getattr(self,'frozen',False):
            try:
                head=self.current()
                if route=='capabilities':
                    return {**self.capabilities(),'head':head,'bindingId':self.binding.binding_id,
                            'modelRevision':self.official.revision['model_revision'],
                            'agents':self.suggestions.registry.capabilities(),
                            'features':['setDiameter','setDepth','setThickness','moveBore','addBlindBore','setSlotWidth','setRibWidth','addCornerFillet'],'batchEnabled':True}
                versions,undo,redo,moves=self.history.catalogue(head)
                prior=reconciliation.interrupted(self.store,versions,moves)
                # Version navigation is shared. A different page must not receive
                # an instruction, private report or any replay credential.
                return {'head':head,'priorTasks':prior,'undoTarget':undo,'redoTarget':redo,
                        'versions':[feature_summary.catalogue(n,self.initial) for n in versions]}
            except HistoryBusy as exc:
                raise Conflict(str(exc)) from exc
            except Exception:
                if any(job.status in ('writing','cancelling') for job in self.jobs.values()):
                    raise Conflict('正在核对写入结果，请稍后刷新')
                self.freeze('当前版本或磁盘文件发生变化，已停止修改，请重新核对。')
        if route=='versions': return self.diagnostic()
        return {**self.capabilities(),'readOnly':True,'ready':False,'recoveryRequired':True}

    def command(self,route,body):
        owner=token(PAGE.get())
        if route in ('assist','assist/cancel'):
            return self.suggestions.request(self,route,body,(owner,token(BOARD.get())),token)
        write=route.startswith('previews/') and route.endswith('/apply') and route.count('/')==2
        once=write or route in ('submit','batches/submit') or route in PREVIEWS
        with self.lock:
            if route in ('capabilities','versions'):
                return self._catalogue(route)
            if route in ('requests/status','requests/cancel'):
                return self._request(route,body,owner)
            if getattr(self,'frozen',False) and not route.startswith('jobs/'):
                raise Conflict(self.notice)
            if once:
                key=token(body.get('key'))
                identity=(owner,key)
                if identity in self.retracted: raise Conflict('此请求已撤回')
                signature=signature_for(route,body)
                pending=getattr(self,'writes',{}).get(identity)
                if pending:
                    if pending[0]!=signature: raise Conflict('幂等键已用于其他请求')
                    return pending[1].summary()
                if identity in self.actions:
                    prior,reply=self.actions[identity]
                    if prior!=signature: raise Conflict('幂等键已用于其他请求')
                    job=self.jobs.get(reply.get('id'))
                    return job.summary() if not write and job else reply
                prior=self._prior(identity,signature=signature)
                if prior is not None: return prior
            if not write:
                reply=self._action(route,body,owner)
                if once: self.actions[identity]=(signature,reply)
                return reply
            pair=self.pair(route.split('/')[1])
            self.writes[identity]=(signature,pair['job'])
        try:
            reply=pair['job'].apply(pair,body)
            with self.lock: self.actions[identity]=(signature,reply)
            return reply
        finally:
            with self.lock: self.writes.pop(identity,None)

    def close(self):
        with self.lock:
            self.freeze('离线会话正在关闭')
            jobs=list(self.jobs.values())
            for job in jobs:
                if job.status in ('queued','running','ready','writing','cancelling'):
                    try:
                        job.cancel()
                    except Conflict:
                        pass  # A committed write must finish reconciliation.
        for job in jobs:
            job.thread.join()

    async def revision(self,request):
        from starlette.responses import JSONResponse
        import asyncio
        def current_binding():
            # Serialize with catalogue and draft reads without blocking the event loop.
            with self.lock:
                self.current()
                return self.binding
        try:
            previous=await asyncio.to_thread(current_binding)
            result=await super().revision(request)
            if previous is not await asyncio.to_thread(current_binding):
                raise Conflict('版本正在变化')
            return result
        except HistoryBusy:
            return JSONResponse(dict(ok=False,error_code='not_ready',message='历史库正忙，请稍后重试'),status_code=409)
        except Exception as exc:
            print('SCA_REVISION_REFUSAL',type(exc).__name__,flush=True)
            return JSONResponse(dict(ok=False,error_code='stale_model',message='历史或输入已变化'),status_code=409)
